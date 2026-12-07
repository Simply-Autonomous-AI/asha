// The thumbnail maker (web plan cloud-connect-artifacts R30, R40, R42; A3's thumbnail part, A18), with a fake
// container runner: what it is given, what it starts, with which flags, and what it accepts back.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  THUMBNAIL_FLAGS,
  containerArgs,
  jpegSize,
  makeThumbnail,
  signatureFormat,
  type ThumbnailDeps,
  type ThumbnailRun,
} from '../../src/daemon/cloud/thumbnail.js';
import type { LogFields } from '../../src/daemon/log.js';

const TAG = `asha-image-thumbnailer:${'d'.repeat(64)}`;

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const JPEG_IN = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2, 3, 4, 5, 6, 7]);
const GIF87 = new TextEncoder().encode('GIF87a....xyz');
const GIF89 = new TextEncoder().encode('GIF89a....xyz');
const WEBP = new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ');
const HTML = new TextEncoder().encode('<html><script>alert(1)</script></html>');

/** A baseline JPEG of `width` x `height`: SOI, an APP0, an SOF0 frame header, EOI, padded to `size` bytes. */
function jpeg(width: number, height: number, size = 64, marker = 0xc0): Buffer {
  const head = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00];
  const sof = [
    0xff,
    marker,
    0x00,
    0x0b,
    0x08,
    height >> 8,
    height & 255,
    width >> 8,
    width & 255,
    0x01,
    0x01,
    0x11,
    0x00,
  ];
  const body = Buffer.from([...head, ...sof]);
  return Buffer.concat([body, Buffer.alloc(Math.max(0, size - body.length - 2)), Buffer.from([0xff, 0xd9])]);
}

interface Logged {
  readonly level: string;
  readonly event: string;
  readonly fields: LogFields | undefined;
}

function world(runs: readonly ThumbnailRun[], tag: string | null = TAG) {
  const calls: { args: readonly string[]; input: Uint8Array; maxStdoutBytes: number; timeoutMs: number }[] = [];
  const logged: Logged[] = [];
  let next = 0;
  const deps: ThumbnailDeps = {
    image: () => Promise.resolve(tag),
    runner: {
      run: (args, input, maxStdoutBytes, timeoutMs) => {
        calls.push({ args, input, maxStdoutBytes, timeoutMs });
        const run = runs[next];
        next += 1;
        if (run === undefined) throw new Error('an unexpected container');
        return Promise.resolve(run);
      },
    },
    logger: {
      info: (event, fields) => logged.push({ level: 'info', event, fields }),
      warn: (event, fields) => logged.push({ level: 'warn', event, fields }),
      error: (event, fields) => logged.push({ level: 'error', event, fields }),
    },
    name: () => 'asha-thumb-0123456789ab',
  };
  return { deps, calls, logged };
}

const exited = (stdout: Buffer, code = 0, overflow = false): ThumbnailRun => ({
  kind: 'exited',
  code,
  stdout,
  overflow,
});
const file = (type: string, bytes: Uint8Array, size = bytes.length) => ({
  id: 'f'.repeat(32),
  type,
  size,
  read: () => Promise.resolve(bytes),
});

describe('R40: the host decides the format from the first 12 bytes, never the name', () => {
  it('accepts each signature for its own declared type, and nothing else', () => {
    expect(signatureFormat('image/png', PNG)).toBe('png');
    expect(signatureFormat('image/jpeg', JPEG_IN)).toBe('jpeg');
    expect(signatureFormat('image/gif', GIF87)).toBe('gif');
    expect(signatureFormat('image/gif', GIF89)).toBe('gif');
    expect(signatureFormat('image/webp', WEBP)).toBe('webp');
    expect(signatureFormat('image/png', JPEG_IN)).toBeNull();
    expect(signatureFormat('image/png', HTML)).toBeNull();
    expect(signatureFormat('image/png', PNG.subarray(0, 7))).toBeNull();
    expect(signatureFormat('image/png', new Uint8Array())).toBeNull();
    expect(signatureFormat('image/webp', new TextEncoder().encode('RIFF\0\0\0\0WAVEfmt '))).toBeNull();
    expect(signatureFormat('image/svg+xml', PNG)).toBeNull();
    expect(signatureFormat('video/mp4', PNG)).toBeNull();
  });
});

describe('R42 / A18: the container', () => {
  it('is started with exactly the plan flags, the exact tag, and the chosen format and quality last', () => {
    expect(containerArgs(TAG, 'asha-thumb-x', 'png', 80)).toEqual([
      'run',
      '--rm',
      '-i',
      '--name',
      'asha-thumb-x',
      '--pull',
      'never',
      '--network',
      'none',
      '--read-only',
      '--user',
      '1000:1000',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--memory',
      '256m',
      '--memory-swap',
      '256m',
      '--cpus',
      '1',
      '--pids-limit',
      '32',
      TAG,
      'png',
      '80',
    ]);
    expect(
      THUMBNAIL_FLAGS.some((flag) => ['-v', '--volume', '--mount', '--privileged', '--cap-add'].includes(flag)),
    ).toBe(false);
  });

  it('refuses a tag that is not the thumbnail image named by a digest', () => {
    expect(() => containerArgs('asha-image-thumbnailer:latest', 'n', 'png', 80)).toThrow(/digest/);
    expect(() => containerArgs(`asha-image-coding:${'d'.repeat(64)}`, 'n', 'png', 80)).toThrow(/digest/);
  });

  it('gives the one file on stdin, reads at most 102,401 bytes, and bounds it at 10 seconds', async () => {
    const { deps, calls } = world([exited(jpeg(320, 213, 700))]);
    const made = await makeThumbnail(deps, file('image/png', PNG));
    expect(made).toEqual({ kind: 'made', jpeg: jpeg(320, 213, 700) });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.input).toEqual(PNG);
    expect(calls[0]?.maxStdoutBytes).toBe(102_401);
    expect(calls[0]?.timeoutMs).toBe(10_000);
    expect(calls[0]?.args).toEqual(containerArgs(TAG, 'asha-thumb-0123456789ab', 'png', 80));
  });

  it("never passes the agent's file name, extension or path", async () => {
    const { deps, calls } = world([exited(jpeg(10, 10))]);
    await makeThumbnail(deps, { ...file('image/png', PNG), name: 'a.png', path: '/channel/out/a.png' } as never);
    expect(calls[0]?.args.join(' ')).not.toMatch(/a\.png|\/channel|\.png/);
  });
});

describe('R30: what comes back, and every way it yields no thumbnail', () => {
  const cases: [string, ThumbnailRun, string][] = [
    ['a non-zero exit', exited(Buffer.alloc(0), 5), 'exit_5'],
    ['a timeout', { kind: 'timeout' }, 'timeout'],
    ['output that is not a JPEG', exited(Buffer.from('<html>')), 'not_jpeg'],
    ['a side over 320 pixels', exited(jpeg(321, 200)), 'over_side'],
    ['a JPEG with no frame header', exited(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), 'no_frame'],
  ];
  for (const [what, run, code] of cases) {
    it(`${what}: no thumbnail, the code ${code} logged by id, and no retry`, async () => {
      const { deps, calls, logged } = world([run]);
      expect(await makeThumbnail(deps, file('image/png', PNG))).toEqual({ kind: 'none', code });
      expect(calls).toHaveLength(1);
      expect(logged).toEqual([
        { level: 'warn', event: 'cloud.thumbnail_none', fields: { id: 'f'.repeat(32), size: PNG.length, code } },
      ]);
    });
  }

  it('a first result over 100 KB that S3 would refuse is made once more at the lower quality, and no third time', async () => {
    const big = exited(jpeg(320, 213, 102_401), 0, true);
    const second = world([big, exited(jpeg(320, 213, 9_000))]);
    expect(await makeThumbnail(second.deps, file('image/webp', WEBP))).toEqual({
      kind: 'made',
      jpeg: jpeg(320, 213, 9_000),
    });
    expect(second.calls.map((c) => c.args.at(-1))).toEqual(['80', '50']);
    const third = world([big, big]);
    expect(await makeThumbnail(third.deps, file('image/webp', WEBP))).toEqual({ kind: 'none', code: 'over_size' });
    expect(third.calls).toHaveLength(2);
  });

  it('a container the runner ended for printing past the bound is over_size, not its exit code, and is made once more', async () => {
    const killed = exited(Buffer.alloc(102_401, 1), 137, true);
    const both = world([killed, killed]);
    expect(await makeThumbnail(both.deps, file('image/png', PNG))).toEqual({ kind: 'none', code: 'over_size' });
    expect(both.calls.map((c) => c.args.at(-1))).toEqual(['80', '50']);
  });

  it('reads the width and height from the frame header (baseline and progressive) without decoding', () => {
    expect(jpegSize(jpeg(320, 213))).toEqual({ width: 320, height: 213 });
    expect(jpegSize(jpeg(17, 320, 64, 0xc2))).toEqual({ width: 17, height: 320 });
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
    expect(jpegSize(Buffer.from([0xff, 0xd8, 0x00]))).toBeNull();
  });
});

describe('A3: which files start a container at all', () => {
  const none: [string, ReturnType<typeof file>, string][] = [
    ['video/mp4', file('video/mp4', PNG), 'not_image_type'],
    ['application/pdf', file('application/pdf', PNG), 'not_image_type'],
    ['image/svg+xml', file('image/svg+xml', PNG), 'not_image_type'],
    ['an HTML file declared image/png', file('image/png', HTML), 'signature_mismatch'],
    ['a JPEG declared image/png', file('image/png', JPEG_IN), 'signature_mismatch'],
    ['a truncated PNG signature', file('image/png', PNG.subarray(0, 5)), 'signature_mismatch'],
    ['a file of 50 MB and one byte', file('image/png', PNG, 50 * 1024 * 1024 + 1), 'input_too_large'],
  ];
  for (const [what, input, code] of none) {
    it(`${what} starts none and logs ${code}`, async () => {
      const { deps, calls, logged } = world([]);
      expect(await makeThumbnail(deps, input)).toEqual({ kind: 'none', code });
      expect(calls).toEqual([]);
      expect(logged.map((l) => l.fields?.['code'])).toEqual([code]);
    });
  }

  it('a file of exactly 50 MB is tried', async () => {
    const { deps, calls } = world([exited(jpeg(1, 1))]);
    await makeThumbnail(deps, file('image/png', PNG, 50 * 1024 * 1024));
    expect(calls).toHaveLength(1);
  });

  it('with the VM down or the image missing, no container is started', async () => {
    const { deps, calls } = world([], null);
    expect(await makeThumbnail(deps, file('image/png', PNG))).toEqual({ kind: 'none', code: 'unavailable' });
    expect(calls).toEqual([]);
  });

  it('a runner that throws is a logged code, never a failure of the upload', async () => {
    const { deps, logged } = world([]);
    const throwing: ThumbnailDeps = { ...deps, runner: { run: () => Promise.reject(new Error('docker gone')) } };
    expect(await makeThumbnail(throwing, file('image/jpeg', JPEG_IN))).toEqual({ kind: 'none', code: 'runner_failed' });
    // The error itself reaches the logging facade, then the code the upload goes on with.
    expect(
      logged.map((l) => [l.level, l.event, l.fields?.['code'], (l.fields?.['error'] as Error | undefined)?.message]),
    ).toEqual([
      ['error', 'cloud.thumbnail_runner_failed', undefined, 'docker gone'],
      ['warn', 'cloud.thumbnail_none', 'runner_failed', undefined],
    ]);
  });
});

describe('the module starts no host program (R30)', () => {
  it('names no sips, qlmanage, child_process or spawn', () => {
    const source = readFileSync(
      join(resolve(import.meta.dirname, '..', '..'), 'src/daemon/cloud/thumbnail.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/\bsips\b|qlmanage|child_process|\bspawn\(|\bexec(File)?\(/);
  });
});

// The GGUF header reader (docs/plans/archive/model-training-team.md R33 (4), (5); A36's header half): the fields the run-model
// checks compare, read from the metadata alone, within 64 MiB and a bound; only the keys the checks read kept, the
// pair count and the bytes kept bounded, and every file operation bounded by the deadline.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  GGUF_HEADER_MAX_BYTES,
  GGUF_HEADER_MAX_KEPT_BYTES,
  GGUF_HEADER_MAX_PAIRS,
  GgufHeaderInvalid,
  readGgufHeader,
  type GgufFile,
} from '../../src/daemon/run-models/gguf-header.js';
import { ggufBytes, qwenPairs } from '../helpers/gguf.js';

const TEMPLATE = '{% for m in messages %}{{ m.content }}{% endfor %}';
const sha256 = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

// Raw pair bytes, for the value types tests/helpers/gguf.ts does not write.
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: bigint | number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const str = (text: string | Buffer): Buffer => {
  const bytes = typeof text === 'string' ? Buffer.from(text, 'utf8') : text;
  return Buffer.concat([u64(bytes.length), bytes]);
};
/** One pair: its key, a u32 value type, then `payload` as the value's bytes. */
const typed = (key: string | Buffer, type: number, payload: Buffer): Buffer =>
  Buffer.concat([str(key), u32(type), payload]);
/** A version-3 file of `pairs`, given as bytes, with `count` as its pair count (theirs by default). */
const raw = (pairs: readonly Buffer[], count: bigint | number = pairs.length): Buffer =>
  Buffer.concat([Buffer.from('GGUF', 'latin1'), u32(3), u64(1), u64(count), ...pairs]);
/** Qwen's five fields as raw pairs, block_count left out for a test to give in a type of its own. */
const fields = (): Buffer[] => [
  typed('general.architecture', 8, str('qwen3')),
  typed('qwen3.embedding_length', 4, u32(4096)),
  typed('general.file_type', 4, u32(15)),
  typed('tokenizer.ggml.tokens', 9, Buffer.concat([u32(8), u64(2), str('a'), str('b')])),
];

describe('readGgufHeader (model-training-team R33 (4), (5))', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mt7fix-gguf-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function file(bytes: Buffer, name = 'model.gguf'): Promise<string> {
    const path = join(dir, name);
    await writeFile(path, bytes);
    return path;
  }

  const strayFailure = vi.fn<(error: unknown) => void>();
  beforeEach(() => {
    strayFailure.mockReset();
  });
  const read = (path: string): Promise<unknown> => readGgufHeader(path, { timeoutMs: 5_000, strayFailure });

  async function reason(bytes: Buffer): Promise<string> {
    const error = await read(await file(bytes)).then(
      () => undefined,
      (e: unknown) => e,
    );
    if (!(error instanceof GgufHeaderInvalid)) throw new Error(`not refused: ${String(error)}`);
    return error.reason;
  }

  it('reads the five fields and the chat template, and gives the same answer for a file cut off after its metadata', async () => {
    const whole = await read(await file(ggufBytes(qwenPairs(TEMPLATE), { tensorBytes: 3 * 1024 * 1024 }), 'a.gguf'));
    expect(whole).toEqual({
      architecture: 'qwen3',
      blockCount: 36,
      embeddingLength: 4096,
      fileType: 15,
      tokenCount: 5,
      chatTemplateSha256: sha256(TEMPLATE),
    });
    expect(await read(await file(ggufBytes(qwenPairs(TEMPLATE)), 'b.gguf'))).toEqual(whole);
    expect(strayFailure).not.toHaveBeenCalled();
  });

  it('gives no template for a file with none, and reads version 2', async () => {
    expect(await read(await file(ggufBytes(qwenPairs(undefined), { version: 2 })))).toEqual({
      architecture: 'qwen3',
      blockCount: 36,
      embeddingLength: 4096,
      fileType: 15,
      tokenCount: 5,
      chatTemplateSha256: undefined,
    });
  });

  it("hashes the template's raw bytes, which need not be UTF-8 (R33 (5))", async () => {
    const bytes = Buffer.from([0x7b, 0x7b, 0xff, 0xfe, 0x7d, 0x7d]);
    const header = (await read(
      await file(
        raw([...fields(), typed('qwen3.block_count', 4, u32(36)), typed('tokenizer.chat_template', 8, str(bytes))]),
      ),
    )) as { chatTemplateSha256: string };
    expect(header.chatTemplateSha256).toBe(sha256(bytes));
    expect(header.chatTemplateSha256).not.toBe(sha256(bytes.toString('utf8')));
  });

  it('refuses metadata of more than 64 MiB, and reads metadata just under it', async () => {
    const pad = (n: number): string => 'x'.repeat(n);
    const base = ggufBytes(qwenPairs('')).length;
    expect(await reason(ggufBytes(qwenPairs(pad(GGUF_HEADER_MAX_BYTES - base + 1))))).toBe(
      `its metadata is over ${String(GGUF_HEADER_MAX_BYTES)} bytes`,
    );
    const template = pad(GGUF_HEADER_MAX_BYTES - base);
    const fits = (await read(await file(ggufBytes(qwenPairs(template)), 'fits.gguf'))) as {
      chatTemplateSha256: string;
    };
    expect(fits.chatTemplateSha256).toBe(sha256(template));
  });

  it('refuses no magic, version 1, a file ending inside its metadata, and a missing or mistyped field', async () => {
    const good = ggufBytes(qwenPairs(TEMPLATE));
    expect(await reason(Buffer.concat([Buffer.from('GGML'), good.subarray(4)]))).toBe('no GGUF magic');
    expect(await reason(ggufBytes(qwenPairs(TEMPLATE), { version: 1 }))).toBe('version 1, not 2 or 3');
    expect(await reason(good.subarray(0, good.length - 3))).toBe('the file ends inside its metadata');
    const without = (key: string) => qwenPairs(TEMPLATE).filter((p) => p.key !== key);
    expect(await reason(ggufBytes(without('qwen3.block_count')))).toBe('no integer qwen3.block_count');
    expect(await reason(ggufBytes(without('general.architecture')))).toBe('no string general.architecture');
    expect(await reason(ggufBytes(without('tokenizer.ggml.tokens')))).toBe('no array tokenizer.ggml.tokens');
    expect(
      await reason(ggufBytes([...without('tokenizer.chat_template'), { key: 'tokenizer.chat_template', u32: 1 }])),
    ).toBe('tokenizer.chat_template is not a string');
  });

  it.each([
    ['u8', 0, Buffer.from([36]), 36],
    ['i8', 1, Buffer.from([0xdc]), -36],
    ['u16', 2, Buffer.from([36, 1]), 292],
    ['i16', 3, Buffer.from([0xdc, 0xff]), -36],
    ['i32', 5, Buffer.from([0xdc, 0xff, 0xff, 0xff]), -36],
    ['u64', 10, u64(36), 36],
    ['i64', 11, Buffer.from([0xdc, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), -36],
  ])('reads a block count given as %s', async (_name, type, payload, expected) => {
    const header = (await read(await file(raw([...fields(), typed('qwen3.block_count', type, payload)])))) as {
      blockCount: number;
    };
    expect(header.blockCount).toBe(expected);
  });

  it('refuses a block count given as a float, a bool, a string or a u64 past 2^53, naming the key', async () => {
    const given = (type: number, payload: Buffer): Buffer =>
      raw([...fields(), typed('qwen3.block_count', type, payload)]);
    expect(await reason(given(6, Buffer.alloc(4)))).toBe('no integer qwen3.block_count');
    expect(await reason(given(7, Buffer.from([1])))).toBe('no integer qwen3.block_count');
    expect(await reason(given(12, Buffer.alloc(8)))).toBe('no integer qwen3.block_count');
    expect(await reason(given(8, str('36')))).toBe('no integer qwen3.block_count');
    expect(await reason(given(10, u64(2n ** 53n)))).toBe('no integer qwen3.block_count');
  });

  it('skips the value of a key the checks do not read, of every type, and refuses a type GGUF has not', async () => {
    const skipped = [
      typed('general.name', 8, str('x'.repeat(5000))),
      typed('general.f32', 6, Buffer.alloc(4)),
      typed('general.bool', 7, Buffer.from([1])),
      typed('general.f64', 12, Buffer.alloc(8)),
      typed('tokenizer.ggml.scores', 9, Buffer.concat([u32(6), u64(3), Buffer.alloc(12)])),
      typed('tokenizer.ggml.merges', 9, Buffer.concat([u32(8), u64(2), str('a b'), str('c d')])),
    ];
    expect(await read(await file(raw([...skipped, ...fields(), typed('qwen3.block_count', 4, u32(36))])))).toEqual({
      architecture: 'qwen3',
      blockCount: 36,
      embeddingLength: 4096,
      fileType: 15,
      tokenCount: 2,
      chatTemplateSha256: undefined,
    });
    expect(await reason(raw([typed('general.x', 13, Buffer.alloc(8)), ...fields()]))).toBe(
      'a value of unknown type 13',
    );
    expect(await reason(raw([typed('general.x', 9, Buffer.concat([u32(9), u64(1)])), ...fields()]))).toBe(
      'an array of arrays',
    );
    expect(await reason(raw([typed('general.x', 9, Buffer.concat([u32(13), u64(1)])), ...fields()]))).toBe(
      'an array of unknown type 13',
    );
  });

  it('refuses a count past 2^53 before reading what it counts', async () => {
    expect(await reason(raw([], 2n ** 53n))).toBe('a count is out of range');
    expect(await reason(raw([typed('general.x', 9, Buffer.concat([u32(0), u64(2n ** 53n)]))]))).toBe(
      'a count is out of range',
    );
  });

  it(`reads ${String(GGUF_HEADER_MAX_PAIRS)} pairs, and refuses one more before reading any`, async () => {
    const extra = (n: number): Buffer[] =>
      Array.from({ length: n }, (_, i) => typed(`general.k${String(i)}`, 4, u32(i)));
    const pairs = [...fields(), typed('qwen3.block_count', 4, u32(36))];
    const most = raw([...pairs, ...extra(GGUF_HEADER_MAX_PAIRS - pairs.length)]);
    expect(await read(await file(most))).toMatchObject({ blockCount: 36 });
    // Nothing follows the count: a reader that read a pair would answer that the file ends inside its metadata.
    expect(await reason(raw([], GGUF_HEADER_MAX_PAIRS + 1))).toBe(
      `${String(GGUF_HEADER_MAX_PAIRS + 1)} metadata pairs, more than ${String(GGUF_HEADER_MAX_PAIRS)}`,
    );
  });

  it(`keeps at most ${String(GGUF_HEADER_MAX_KEPT_BYTES)} bytes of keys and architecture, refused before they are read`, async () => {
    const pairs = [...fields(), typed('qwen3.block_count', 4, u32(36))];
    const keptNow = ['general.architecture', 'qwen3', 'qwen3.embedding_length', 'general.file_type']
      .concat(['tokenizer.ggml.tokens', 'qwen3.block_count'])
      .reduce((sum, k) => sum + k.length, 0);
    const pad = (n: number): Buffer => typed(`general.${'k'.repeat(n - 'general.'.length)}`, 4, u32(0));
    expect(await read(await file(raw([...pairs, pad(GGUF_HEADER_MAX_KEPT_BYTES - keptNow)])))).toMatchObject({
      blockCount: 36,
    });
    const over = `its keys are over ${String(GGUF_HEADER_MAX_KEPT_BYTES)} bytes`;
    expect(await reason(raw([...pairs, pad(GGUF_HEADER_MAX_KEPT_BYTES - keptNow + 1)]))).toBe(over);
    // A key that says it is 64 MiB long, and is not there: refused on its length alone.
    expect(await reason(raw([u64(GGUF_HEADER_MAX_BYTES)], 1))).toBe(over);
  });

  it('refuses a key given twice, and a key or architecture that is not UTF-8', async () => {
    const pairs = [...fields(), typed('qwen3.block_count', 4, u32(36))];
    expect(await reason(raw([...pairs, typed('qwen3.block_count', 4, u32(40))]))).toBe(
      'the key qwen3.block_count is given twice',
    );
    expect(await reason(raw([typed(Buffer.from([0x67, 0xff]), 4, u32(0)), ...pairs]))).toBe('a key is not UTF-8');
    expect(await reason(raw([typed('general.architecture', 8, str(Buffer.from([0xff])))]))).toBe(
      'general.architecture is not UTF-8',
    );
  });

  it('refuses a FIFO as no regular file, at once, without waiting for a writer', async () => {
    const fifo = join(dir, 'fifo.gguf');
    execFileSync('mkfifo', [fifo]);
    const error = await readGgufHeader(fifo, { timeoutMs: 5_000, strayFailure }).catch((e: unknown) => e);
    expect(error).toEqual(new GgufHeaderInvalid(fifo, 'it is not a regular file'));
  });

  it('refuses a read that passes its bound', async () => {
    const path = await file(ggufBytes(qwenPairs(TEMPLATE)));
    // The first reading sets the deadline at 5,000; the next is past it.
    const readings = [0, 5_001];
    const now = (): number => readings.shift() ?? 5_001;
    const error = await readGgufHeader(path, { timeoutMs: 5_000, now, strayFailure }).catch((e: unknown) => e);
    expect(error).toEqual(new GgufHeaderInvalid(path, 'its metadata was not read in time'));
  });

  /** A file whose operations settle when the test says, each recorded. */
  function stalled(): {
    file: GgufFile;
    calls: string[];
    readNow: { resolve: (n: number) => void; reject: (e: Error) => void } | undefined;
  } {
    const state: ReturnType<typeof stalled> = {
      calls: [],
      readNow: undefined,
      file: {
        read: () => {
          state.calls.push('read');
          return new Promise((resolve, reject) => {
            state.readNow = {
              resolve: (n) => {
                resolve({ bytesRead: n });
              },
              reject,
            };
          });
        },
        stat: () => {
          state.calls.push('stat');
          return Promise.resolve({ isFile: () => true });
        },
        close: () => {
          state.calls.push('close');
          return Promise.resolve();
        },
      },
    };
    return state;
  }

  it('refuses a read that does not settle by the deadline, closes the file, and sends its later failure on', async () => {
    const s = stalled();
    const error = await readGgufHeader('/stalled.gguf', {
      timeoutMs: 50,
      strayFailure,
      open: () => Promise.resolve(s.file),
    }).catch((e: unknown) => e);
    expect(error).toEqual(new GgufHeaderInvalid('/stalled.gguf', 'its metadata was not read in time'));
    expect(s.calls).toEqual(['stat', 'read', 'close']);
    expect(strayFailure).not.toHaveBeenCalled();
    const eio = new Error('EIO');
    s.readNow?.reject(eio);
    await vi.waitFor(() => {
      expect(strayFailure).toHaveBeenCalledWith(eio);
    });
    expect(strayFailure).toHaveBeenCalledTimes(1);
  });

  it('refuses an open that does not settle by the deadline, and closes the file it opens later', async () => {
    const s = stalled();
    let opened: ((file: GgufFile) => void) | undefined;
    const error = await readGgufHeader('/stalled.gguf', {
      timeoutMs: 50,
      strayFailure,
      open: () =>
        new Promise((resolve) => {
          opened = resolve;
        }),
    }).catch((e: unknown) => e);
    expect(error).toEqual(new GgufHeaderInvalid('/stalled.gguf', 'its metadata was not read in time'));
    expect(s.calls).toEqual([]);
    opened?.(s.file);
    await vi.waitFor(() => {
      expect(s.calls).toEqual(['close']);
    });
    expect(strayFailure).not.toHaveBeenCalled();
  });

  it("throws a close's failure after a good read, and sends it on after a refused one, keeping the refusal", async () => {
    const good = ggufBytes(qwenPairs(TEMPLATE));
    const eio = new Error('EIO on close');
    const failingClose = (bytes: Buffer): GgufFile => ({
      read: (into, offset, length, position) => {
        const n = bytes.copy(into, offset, position, Math.min(bytes.length, position + length));
        return Promise.resolve({ bytesRead: n });
      },
      stat: () => Promise.resolve({ isFile: () => true }),
      close: () => Promise.reject(eio),
    });
    const options = (bytes: Buffer) => ({
      timeoutMs: 5_000,
      strayFailure,
      open: () => Promise.resolve(failingClose(bytes)),
    });
    await expect(readGgufHeader('/a.gguf', options(good))).rejects.toBe(eio);
    expect(strayFailure).not.toHaveBeenCalled();
    const refused = await readGgufHeader('/b.gguf', options(good.subarray(0, 10))).catch((e: unknown) => e);
    expect(refused).toEqual(new GgufHeaderInvalid('/b.gguf', 'the file ends inside its metadata'));
    expect(strayFailure).toHaveBeenCalledWith(eio);
    expect(strayFailure).toHaveBeenCalledTimes(1);
  });

  it('refuses a file that is not a regular file before reading it, and lets a failure to open through', async () => {
    const s = stalled();
    const error = await readGgufHeader('/dir', {
      timeoutMs: 5_000,
      strayFailure,
      open: () => Promise.resolve({ ...s.file, stat: () => Promise.resolve({ isFile: () => false }) }),
    }).catch((e: unknown) => e);
    expect(error).toEqual(new GgufHeaderInvalid('/dir', 'it is not a regular file'));
    expect(s.calls).toEqual(['close']);
    const missing = join(dir, 'missing.gguf');
    await expect(read(missing)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

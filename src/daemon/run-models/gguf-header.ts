// A GGUF file's header metadata, read with no tensor data (docs/plans/archive/model-training-team.md R33 (4), (5)): the fields
// by which the daemon checks that a run's file is its base's — the architecture, its block count and embedding length,
// the file type, the count of the tokenizer's tokens — and the sha256 of the chat template the file embeds. At most
// GGUF_HEADER_MAX_BYTES of metadata are read, within the caller's bound; the tensor infos and data that follow are never
// read, so a file cut off after its metadata gives the same answer.
//
// Only what the checks compare is kept: the value of every other key is skipped unread, the template is hashed as it
// is read and never held, and the pair count and the bytes kept (every key, for the duplicate check, and the
// architecture's name) are bounded before the pairs are read (GGUF_HEADER_MAX_PAIRS, GGUF_HEADER_MAX_KEPT_BYTES).
//
// The layout is GGUF version 2 or 3 (the two with 64-bit counts), little-endian: the magic "GGUF", a u32 version, a
// u64 tensor count, a u64 count of key-value pairs, then each pair as a string key, a u32 value type and the value.

import { createHash, type Hash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** The most bytes of metadata read (R33 (4): "at most 64 MiB of it"). */
export const GGUF_HEADER_MAX_BYTES = 64 * 1024 * 1024;

/**
 * The most metadata pairs a header may have. R33 and R37 state none: the lead's call, 2026-11-26, the smallest power
 * of two the nine GGUF headers in the dev Mac's model cache fit, which hold 23 to 53 pairs (the plan's Status).
 */
export const GGUF_HEADER_MAX_PAIRS = 64;

/**
 * The most bytes the reader keeps: every key, for the duplicate check, and the architecture's name. The same call and
 * the same nine headers, which keep 526 to 1,309.
 */
export const GGUF_HEADER_MAX_KEPT_BYTES = 2048;

/** How much is read from the file at a time. */
const CHUNK_BYTES = 1024 * 1024;

/** The header fields R33 (4) and (5) compare. */
export interface GgufHeader {
  readonly architecture: string;
  readonly blockCount: number;
  readonly embeddingLength: number;
  readonly fileType: number;
  readonly tokenCount: number;
  /** The sha256 of `tokenizer.chat_template`'s raw bytes (R33 (5)), or undefined when the file has none. */
  readonly chatTemplateSha256: string | undefined;
}

/** The header cannot be read as GGUF, is over a bound, or lacks a field R33 compares: names the reason. */
export class GgufHeaderInvalid extends Error {
  constructor(
    readonly path: string,
    readonly reason: string,
  ) {
    super(`${path}: not a GGUF header R33 can read: ${reason}`);
    this.name = 'GgufHeaderInvalid';
  }
}

/** The file as the reader uses it: node's FileHandle has this shape. */
export interface GgufFile {
  read(into: Buffer, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
  stat(): Promise<{ isFile(): boolean }>;
  close(): Promise<void>;
}

/** GGUF value types (gguf_type in llama.cpp's gguf.h). */
const T = {
  u8: 0,
  i8: 1,
  u16: 2,
  i16: 3,
  u32: 4,
  i32: 5,
  f32: 6,
  bool: 7,
  string: 8,
  array: 9,
  u64: 10,
  i64: 11,
  f64: 12,
} as const;

/** The fixed size of each scalar type; a string and an array have none. */
const SCALAR_BYTES: Readonly<Record<number, number>> = {
  [T.u8]: 1,
  [T.i8]: 1,
  [T.u16]: 2,
  [T.i16]: 2,
  [T.u32]: 4,
  [T.i32]: 4,
  [T.f32]: 4,
  [T.bool]: 1,
  [T.u64]: 8,
  [T.i64]: 8,
  [T.f64]: 8,
};

/** A kept value: a whole number, the architecture's name, a template's sha256, an array's count, or some other value. */
type Value =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'template'; readonly sha256: string }
  | { readonly kind: 'array'; readonly count: number }
  | { readonly kind: 'other' };

const ARCHITECTURE = 'general.architecture';
const TEMPLATE = 'tokenizer.chat_template';
const TOKENS = 'tokenizer.ggml.tokens';
const FILE_TYPE = 'general.file_type';

/** Whether a key's value is one the checks read: the architecture is not known until its pair is, so any prefix. */
function needed(key: string): boolean {
  return (
    key === ARCHITECTURE ||
    key === TEMPLATE ||
    key === TOKENS ||
    key === FILE_TYPE ||
    key.endsWith('.block_count') ||
    key.endsWith('.embedding_length')
  );
}

/** Every file operation, bounded by the read's deadline: one that has not settled by then is refused. */
class Clock {
  constructor(
    private readonly path: string,
    private readonly deadline: number,
    private readonly now: () => number,
    /** Where a file operation's failure goes when no answer carries it: it settled after the deadline (PRINCIPLES §11). */
    private readonly strayFailure: (error: unknown) => void,
  ) {}

  late(): GgufHeaderInvalid {
    return new GgufHeaderInvalid(this.path, 'its metadata was not read in time');
  }

  /** Starts `operation` unless the deadline has passed, and settles it within what is left of it. */
  async within<V>(operation: () => Promise<V>, abandoned: (value: V) => void = () => undefined): Promise<V> {
    if (this.now() > this.deadline) throw this.late();
    return this.settle(operation(), abandoned);
  }

  /** `pending` within what is left of the deadline, if anything; `abandoned` takes its value if it comes later. */
  async settle<V>(pending: Promise<V>, abandoned: (value: V) => void = () => undefined): Promise<V> {
    let timer: NodeJS.Timeout | undefined;
    const expiry = new Promise<'late'>((resolve) => {
      timer = setTimeout(
        () => {
          resolve('late');
        },
        Math.max(0, this.deadline - this.now()),
      );
    });
    try {
      const first = await Promise.race([pending.then((value) => ({ value })), expiry]);
      if (first !== 'late') return first.value;
      pending.then(abandoned, this.strayFailure);
      throw this.late();
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Reads forward from a file, at most GGUF_HEADER_MAX_BYTES, each read within the clock's deadline. */
class Cursor {
  /** The bytes fetched and not yet consumed start at buffer[start]; buffer[0] is the file's byte at `base`. */
  private buffer = Buffer.alloc(0);
  private start = 0;
  private base = 0;

  constructor(
    private readonly file: GgufFile,
    private readonly path: string,
    private readonly clock: Clock,
  ) {}

  private async ensure(bytes: number): Promise<void> {
    if (this.base + this.start + bytes > GGUF_HEADER_MAX_BYTES)
      throw new GgufHeaderInvalid(this.path, `its metadata is over ${String(GGUF_HEADER_MAX_BYTES)} bytes`);
    while (this.buffer.length - this.start < bytes) {
      const fetched = this.base + this.buffer.length;
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, GGUF_HEADER_MAX_BYTES - fetched));
      const { bytesRead } = await this.clock.within(() => this.file.read(chunk, 0, chunk.length, fetched));
      if (bytesRead === 0) throw new GgufHeaderInvalid(this.path, 'the file ends inside its metadata');
      this.buffer = Buffer.concat([this.buffer.subarray(this.start), chunk.subarray(0, bytesRead)]);
      this.base += this.start;
      this.start = 0;
    }
  }

  async bytes(n: number): Promise<Buffer> {
    await this.ensure(n);
    const out = this.buffer.subarray(this.start, this.start + n);
    this.start += n;
    return out;
  }

  async u32(): Promise<number> {
    return (await this.bytes(4)).readUInt32LE(0);
  }

  async u64(): Promise<number> {
    const v = (await this.bytes(8)).readBigUInt64LE(0);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new GgufHeaderInvalid(this.path, 'a count is out of range');
    return Number(v);
  }

  /** `n` bytes, in pieces so that no one allocation passes a chunk; the bound still holds over the whole. */
  async each(n: number, use: (piece: Buffer) => void): Promise<void> {
    let left = n;
    while (left > 0) {
      const step = Math.min(left, CHUNK_BYTES);
      use(await this.bytes(step));
      left -= step;
    }
  }

  async skip(n: number): Promise<void> {
    await this.each(n, () => undefined);
  }

  async hash(n: number, into: Hash): Promise<void> {
    await this.each(n, (piece) => into.update(piece));
  }
}

/** Counts what the reader keeps, and decodes a kept string as UTF-8, refusing bytes that are not. */
class Kept {
  private bytes = 0;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  constructor(private readonly path: string) {}

  async text(c: Cursor, what: string): Promise<string> {
    const length = await c.u64();
    this.bytes += length;
    if (this.bytes > GGUF_HEADER_MAX_KEPT_BYTES)
      throw new GgufHeaderInvalid(this.path, `its keys are over ${String(GGUF_HEADER_MAX_KEPT_BYTES)} bytes`);
    try {
      return this.decoder.decode(await c.bytes(length));
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new GgufHeaderInvalid(this.path, `${what} is not UTF-8`);
    }
  }
}

function integer(b: Buffer, type: number): number | undefined {
  switch (type) {
    case T.u8:
      return b.readUInt8(0);
    case T.i8:
      return b.readInt8(0);
    case T.u16:
      return b.readUInt16LE(0);
    case T.i16:
      return b.readInt16LE(0);
    case T.u32:
      return b.readUInt32LE(0);
    case T.i32:
      return b.readInt32LE(0);
    case T.u64:
      return Number(b.readBigUInt64LE(0));
    case T.i64:
      return Number(b.readBigInt64LE(0));
    default:
      return undefined; // f32, f64 and bool: no whole number
  }
}

/** Skips an array's elements, refusing an element type GGUF has not. */
async function skipArray(c: Cursor, inner: number, count: number, path: string): Promise<void> {
  if (inner === T.string) for (let i = 0; i < count; i++) await c.skip(await c.u64());
  else if (inner === T.array) throw new GgufHeaderInvalid(path, 'an array of arrays');
  else {
    const size = SCALAR_BYTES[inner];
    if (size === undefined) throw new GgufHeaderInvalid(path, `an array of unknown type ${String(inner)}`);
    await c.skip(size * count);
  }
}

/** One pair's value: kept when its key is needed, skipped unread otherwise. */
async function value(c: Cursor, kept: Kept, key: string, type: number, path: string): Promise<Value> {
  if (type === T.string) {
    if (key === ARCHITECTURE) return { kind: 'string', value: await kept.text(c, ARCHITECTURE) };
    const length = await c.u64();
    if (key === TEMPLATE) {
      const sha = createHash('sha256');
      await c.hash(length, sha);
      return { kind: 'template', sha256: sha.digest('hex') };
    }
    await c.skip(length);
    return { kind: 'other' };
  }
  if (type === T.array) {
    const inner = await c.u32();
    const count = await c.u64();
    await skipArray(c, inner, count, path);
    return { kind: 'array', count };
  }
  const size = SCALAR_BYTES[type];
  if (size === undefined) throw new GgufHeaderInvalid(path, `a value of unknown type ${String(type)}`);
  const n = integer(await c.bytes(size), type);
  return n === undefined ? { kind: 'other' } : { kind: 'number', value: n };
}

async function openRegular(path: string): Promise<GgufFile> {
  // Non-blocking, so that a FIFO opens at once and is refused as no regular file, rather than waiting for a writer.
  return open(path, constants.O_RDONLY | constants.O_NONBLOCK);
}

/**
 * Reads the metadata of the GGUF file at `path`, within `timeoutMs`; reads no tensor data. Throws GgufHeaderInvalid.
 * Every file operation is bounded by the deadline. A failure no answer carries goes to `strayFailure`: an operation's
 * that settles after the deadline refused the read, or a close's after the read was refused; a file opened after the
 * deadline is closed.
 */
export async function readGgufHeader(
  path: string,
  options: {
    readonly timeoutMs: number;
    readonly strayFailure: (error: unknown) => void;
    readonly now?: () => number;
    readonly open?: (path: string) => Promise<GgufFile>;
  },
): Promise<GgufHeader> {
  const now = options.now ?? Date.now;
  const clock = new Clock(path, now() + options.timeoutMs, now, options.strayFailure);
  const file = await clock.within(
    () => (options.open ?? openRegular)(path),
    (opened) => {
      opened.close().catch(options.strayFailure);
    },
  );
  let outcome: { readonly header: GgufHeader } | { readonly error: unknown };
  try {
    if (!(await clock.within(() => file.stat())).isFile())
      throw new GgufHeaderInvalid(path, 'it is not a regular file');
    outcome = { header: await pairsOf(new Cursor(file, path, clock), path) };
  } catch (error) {
    outcome = { error };
  }
  try {
    // Closed even past the deadline, so that no file is left open; a close that does not end in time is refused too.
    await clock.settle(file.close());
  } catch (error) {
    // A close that fails refuses a read that otherwise succeeded; a read already refused keeps its reason, and the
    // close's failure goes where every failure no answer carries goes.
    if ('header' in outcome) throw error;
    options.strayFailure(error);
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.header;
}

async function pairsOf(c: Cursor, path: string): Promise<GgufHeader> {
  if ((await c.bytes(4)).toString('latin1') !== 'GGUF') throw new GgufHeaderInvalid(path, 'no GGUF magic');
  const version = await c.u32();
  if (version !== 2 && version !== 3) throw new GgufHeaderInvalid(path, `version ${String(version)}, not 2 or 3`);
  await c.u64(); // the tensor count: the tensors are never read
  const pairs = await c.u64();
  if (pairs > GGUF_HEADER_MAX_PAIRS)
    throw new GgufHeaderInvalid(path, `${String(pairs)} metadata pairs, more than ${String(GGUF_HEADER_MAX_PAIRS)}`);
  const kept = new Kept(path);
  const keys = new Set<string>();
  const kv = new Map<string, Value>();
  for (let i = 0; i < pairs; i++) {
    const key = await kept.text(c, 'a key');
    // llama.cpp's gguf_init_from_file refuses a key given twice; so does this reader, rather than keep either value.
    if (keys.has(key)) throw new GgufHeaderInvalid(path, `the key ${key} is given twice`);
    keys.add(key);
    const v = await value(c, kept, key, await c.u32(), path);
    if (needed(key)) kv.set(key, v);
  }
  return headerOf(kv, path);
}

function headerOf(kv: ReadonlyMap<string, Value>, path: string): GgufHeader {
  const architectureValue = kv.get(ARCHITECTURE);
  if (architectureValue?.kind !== 'string') throw new GgufHeaderInvalid(path, `no string ${ARCHITECTURE}`);
  const architecture = architectureValue.value;
  const whole = (key: string): number => {
    const v = kv.get(key);
    if (v?.kind !== 'number' || !Number.isSafeInteger(v.value)) throw new GgufHeaderInvalid(path, `no integer ${key}`);
    return v.value;
  };
  const tokens = kv.get(TOKENS);
  if (tokens?.kind !== 'array') throw new GgufHeaderInvalid(path, `no array ${TOKENS}`);
  const template = kv.get(TEMPLATE);
  if (template !== undefined && template.kind !== 'template')
    throw new GgufHeaderInvalid(path, `${TEMPLATE} is not a string`);
  return {
    architecture,
    blockCount: whole(`${architecture}.block_count`),
    embeddingLength: whole(`${architecture}.embedding_length`),
    fileType: whole(FILE_TYPE),
    tokenCount: tokens.count,
    chatTemplateSha256: template?.sha256,
  };
}

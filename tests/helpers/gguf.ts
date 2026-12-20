// A GGUF file's bytes for tests (docs/plans/archive/model-training-team.md R33 (4), (5)): a version-3 header with the pairs
// given, then `tensorBytes` bytes standing for the tensor infos and data, which the header reader never reads.

/** One pair: a string, an unsigned 32-bit integer, or an array of strings. */
export type GgufPair =
  | { readonly key: string; readonly string: string }
  | { readonly key: string; readonly u32: number }
  | { readonly key: string; readonly strings: readonly string[] };

function str(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(8);
  length.writeBigUInt64LE(BigInt(bytes.length));
  return Buffer.concat([length, bytes]);
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

function pair(p: GgufPair): Buffer {
  if ('string' in p) return Buffer.concat([str(p.key), u32(8), str(p.string)]);
  if ('u32' in p) return Buffer.concat([str(p.key), u32(4), u32(p.u32)]);
  return Buffer.concat([str(p.key), u32(9), u32(8), u64(p.strings.length), ...p.strings.map(str)]);
}

/** The bytes of a GGUF file of `version` (3 by default) holding `pairs`, then `tensorBytes` bytes of 0xAB. */
export function ggufBytes(
  pairs: readonly GgufPair[],
  options: { tensorBytes?: number; version?: number } = {},
): Buffer {
  return Buffer.concat([
    Buffer.from('GGUF', 'latin1'),
    u32(options.version ?? 3),
    u64(1),
    u64(pairs.length),
    ...pairs.map(pair),
    Buffer.alloc(options.tensorBytes ?? 0, 0xab),
  ]);
}

/** A base's header pairs as llama.cpp writes them for a Qwen 3 file, with `template` as its chat template. */
export function qwenPairs(
  template: string | undefined,
  changes: Partial<Record<string, number | string>> = {},
): GgufPair[] {
  const architecture = String(changes['general.architecture'] ?? 'qwen3');
  const pairs: GgufPair[] = [
    { key: 'general.architecture', string: architecture },
    { key: `${architecture}.block_count`, u32: Number(changes['block_count'] ?? 36) },
    { key: `${architecture}.embedding_length`, u32: Number(changes['embedding_length'] ?? 4096) },
    { key: 'general.file_type', u32: Number(changes['general.file_type'] ?? 15) },
    {
      key: 'tokenizer.ggml.tokens',
      strings: Array.from({ length: Number(changes['tokens'] ?? 5) }, (_, i) => `t${String(i)}`),
    },
  ];
  return template === undefined ? pairs : [...pairs, { key: 'tokenizer.chat_template', string: template }];
}

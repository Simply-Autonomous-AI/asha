// The model training pack's `quantise` block's refusals before it converts anything (docs/plans/archive/model-training-team.md
// R16, R26): both or neither of its two sources, a source job that left no fused model, no tools from the daemon, and
// tools of two engines' folders, each refused naming what is wrong, under the host's Python. The conversion itself is
// the studio's test, tests/train/model-training-quantise.test.ts.

import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { cleanUp, jobCopy, runBlock } from '../helpers/model-training-block-run.js';

afterEach(cleanUp);

const FUSE_JOB = '3c4d5e6f708192a3';
const PARITY_JOB = '2b3c4d5e6f708192';
const FUSED = { 'fused/model.safetensors.index.json': '{"weight_map": {}}' };
const under = (folder: string, files: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).map(([p, v]) => [`${folder}/${p}`, v]));

async function refused(
  files: Readonly<Record<string, string>>,
  args: (at: (p: string) => string) => Record<string, unknown>,
): Promise<readonly [number, readonly string[]]> {
  const ran = await runBlock('quantise', { files, args });
  return [ran.code, ran.stderr];
}

/** rwxr-xr-x */
const EXECUTABLE = 0o755;

const TOOLS = {
  'engine/convert/convert_hf_to_gguf.py': '',
  'engine/bin/llama-quantize': '',
  'other/bin/llama-quantize': '',
};

describe('quantise refuses before it converts anything (R16, R26)', () => {
  it('refuses both of fused and parity, and neither', async () => {
    const files = { ...under('fused', jobCopy(FUSE_JOB, FUSED)), ...under('parity', jobCopy(PARITY_JOB, FUSED)) };
    const one = [1, ['quantise: exactly one of fused and parity must be given']];
    expect(await refused(files, (at) => ({ fused: at('fused'), parity: at('parity') }))).toEqual(one);
    expect(await refused({}, () => ({}))).toEqual(one);
  });

  it('refuses a source job that left no fused model, and tools the daemon did not give', async () => {
    expect(await refused(under('parity', jobCopy(PARITY_JOB)), (at) => ({ parity: at('parity') }))).toEqual([
      1,
      ['quantise: the parity job left no fused/ model'],
    ]);
    expect(await refused(under('parity', jobCopy(PARITY_JOB, FUSED)), (at) => ({ parity: at('parity') }))).toEqual([
      1,
      ['quantise: the daemon gave no converter and quantiser'],
    ]);
  });

  it('refuses a converter and a quantiser of two engines’ folders, and an engine with no engine.json', async () => {
    const files = { ...under('parity', jobCopy(PARITY_JOB, FUSED)), ...TOOLS };
    const tools = (quantize: string) => (at: (p: string) => string) => ({
      parity: at('parity'),
      convert: at('engine/convert/convert_hf_to_gguf.py'),
      quantize: at(quantize),
    });
    expect(await refused(files, tools('other/bin/llama-quantize'))).toEqual([
      1,
      ["quantise: the converter and the quantiser are not of one engine's folder"],
    ]);
    expect(await refused(files, tools('engine/bin/llama-quantize'))).toEqual([
      1,
      ["quantise: the engine's engine.json could not be read"],
    ]);
  });

  it('refuses a quantiser that fails, the bytes of its log that are not UTF-8 replaced', async () => {
    const engine = await mkdtemp(join(tmpdir(), 'asha-engine-'));
    try {
      await mkdir(join(engine, 'convert'));
      await mkdir(join(engine, 'bin'));
      await writeFile(join(engine, 'engine.json'), JSON.stringify({ id: 'e', commit: 'c' }));
      await writeFile(join(engine, 'convert', 'convert_hf_to_gguf.py'), '');
      const quantize = join(engine, 'bin', 'llama-quantize');
      await writeFile(quantize, "#!/bin/sh\nprintf 'bad \\304 byte\\n' >&2\nexit 3\n");
      await chmod(quantize, EXECUTABLE);
      expect(
        await refused(under('parity', jobCopy(PARITY_JOB, FUSED)), (at) => ({
          parity: at('parity'),
          convert: join(engine, 'convert', 'convert_hf_to_gguf.py'),
          quantize,
        })),
      ).toEqual([1, ['quantise: llama-quantize exited 3: bad \uFFFD byte']]);
    } finally {
      await rm(engine, { recursive: true, force: true });
    }
  });
});

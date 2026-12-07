// The models a telemetry sample names as loaded (the web plan cloud-connect-wake-telemetry R28 as amended 2026-12-06;
// the owner: "they're hosting multiple models, like HiDream and Qwen, but the Overview and Servers pages only show the
// server as hosting a single model").

import { describe, expect, it } from 'vitest';

import { loadedListOk, loadedModels, rungKind, servedName } from '../../src/daemon/cloud/loaded-models.js';
import { rungName } from '../../src/daemon/modules/ladder.js';
import { servedEntry } from '../helpers/licence-fixtures.js';

const chat = servedEntry('qwen3-vl-8b-instruct-q4_k_m', 'Qwen/Qwen3-VL-8B-Instruct-GGUF', 19);

describe('the loaded models', () => {
  it('names the chat model llama.cpp serves, then each environment pipeline, by id, name, kind, peak and pack', () => {
    expect(
      loadedModels(
        [chat],
        [
          {
            env: 'image_generation/images',
            rung: 'hidream-i1-fast',
            peakGiB: 75.2,
            floorGiB: 27,
            command: 'generate',
            name: 'HiDream-I1 Fast',
          },
          {
            env: 'image_edit/edits',
            rung: 'qwen-image-edit-2511',
            peakGiB: 81.1,
            floorGiB: 27,
            command: 'edit',
            name: 'Qwen-Image-Edit 2511',
          },
        ],
      ),
    ).toEqual([
      { id: 'qwen3-vl-8b-instruct-q4_k_m', name: 'Qwen3-VL-8B-Instruct', kind: 'chat', gib: 19, module: null },
      { id: 'hidream-i1-fast', name: 'HiDream-I1 Fast', kind: 'image', gib: 75.2, module: 'image_generation' },
      { id: 'qwen-image-edit-2511', name: 'Qwen-Image-Edit 2511', kind: 'edit', gib: 81.1, module: 'image_edit' },
    ]);
    expect(loadedModels([], [])).toEqual([]);
  });

  it("names a rung by its summary's words before the first colon or comma", () => {
    expect(
      [
        'Qwen-Image-Edit 2511 Lightning: the edit rung',
        'Wan 2.2 T2V A14B with Lightning, 4 steps at 640 square',
        'Model-free',
        `${'x'.repeat(70)}: long`,
      ].map(rungName),
    ).toEqual(['Qwen-Image-Edit 2511 Lightning', 'Wan 2.2 T2V A14B with Lightning', 'Model-free', 'x'.repeat(64)]);
  });

  it('names a served model by its repository less -GGUF, and kinds a pipeline by its command and environment', () => {
    expect(['Qwen/Qwen3-VL-8B-Instruct-GGUF', 'Org/plain', 'Org/x-gguf'].map(servedName)).toEqual([
      'Qwen3-VL-8B-Instruct',
      'plain',
      'x',
    ]);
    expect([
      rungKind('image_generation/images', 'generate'),
      rungKind('image_generation/images', 'edit'),
      rungKind('video_generation/video', 'extend'),
    ]).toEqual(['image', 'edit', 'video']);
  });

  it('takes a loaded list of exactly its form, at most eight, and refuses a path, a slash in a name or a key more', () => {
    const one = {
      id: 'hidream-i1-fast',
      name: 'HiDream-I1 Fast',
      kind: 'image',
      gib: 75.2,
      module: 'image_generation',
    };
    expect(
      [
        [],
        [one],
        [{ ...one, module: null }],
        Array.from({ length: 8 }, () => one),
        Array.from({ length: 9 }, () => one),
        [{ ...one, id: 'models/a.gguf' }],
        [{ ...one, name: 'a/b' }],
        [{ ...one, name: '' }],
        [{ ...one, kind: 'audio' }],
        [{ ...one, gib: -1 }],
        [{ ...one, prompt: 'x' }],
        'hidream-i1-fast',
      ].map(loadedListOk),
    ).toEqual([true, true, true, true, false, false, false, false, false, false, false, false]);
  });
});

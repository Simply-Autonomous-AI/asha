// docs/plans/archive/coding-agent.md R1, A1: each chat entry records the window its GGUF states, `serve.trainedContext`, and
// serves at it or says why not in `serve.contextReason`. The parser refuses an entry over its trained window, and one
// below it with no reason; the shipped catalogue carries the trained window on every chat entry, and each entry still
// at 8,192 names the owner's record that set it, `model-server-memory`.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DefinitionError, parseCatalogueEntry } from '../../src/daemon/definitions/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { thrownBy } from '../helpers/thrown.js';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

const entry = (serve: Record<string, unknown>): Record<string, unknown> => ({
  kind: 'chat',
  id: 'm-1',
  repo: 'Org/Model-GGUF',
  revision: 'a'.repeat(40),
  weights: 'model.gguf',
  files: [
    { path: 'model.gguf', size: 10, sha256: 'b'.repeat(64) },
    { path: 'LICENSE', size: 2, sha256: 'c'.repeat(64) },
  ],
  license: {
    id: 'apache-2.0',
    source: `https://huggingface.co/Org/Model-GGUF/blob/${'a'.repeat(40)}/LICENSE`,
    verified: '2026-11-26',
  },
  serve: { residentPeakGiB: 3.5, ...serve },
  chat: { temperature: 0 },
  toolCallStart: '<tool_call>\n',
});

function refusal(raw: unknown): string {
  const error = thrownBy(() => parseCatalogueEntry(raw, 'catalogue/m-1.json'));
  expect((error as Error).constructor).toBe(DefinitionError);
  return (error as Error).message;
}

describe('a chat entry against its trained window (coding-agent R1, A1)', () => {
  it('refuses a contextSize above trainedContext, naming the entry', () => {
    expect(refusal(entry({ contextSize: 40_961, trainedContext: 40_960, contextReason: 'r' }))).toBe(
      'catalogue/m-1.json: serve.contextSize 40961 is over serve.trainedContext 40960, the window its GGUF states (docs/plans/archive/coding-agent.md R1)',
    );
  });

  it('refuses a contextSize below trainedContext with no contextReason, naming the entry', () => {
    expect(refusal(entry({ contextSize: 8192, trainedContext: 40_960 }))).toBe(
      'catalogue/m-1.json: serve.contextSize 8192 is below serve.trainedContext 40960 and gives no serve.contextReason (docs/plans/archive/coding-agent.md R1)',
    );
  });

  it('refuses a trainedContext that is not a positive integer', () => {
    expect(refusal(entry({ contextSize: 8192, trainedContext: 0 }))).toBe(
      'catalogue/m-1.json: serve.trainedContext must be a positive integer',
    );
  });

  it('loads a contextSize equal to trainedContext with no reason, and one below it with a reason', () => {
    expect(parseCatalogueEntry(entry({ contextSize: 40_960, trainedContext: 40_960 }), 'c.json')).toMatchObject({
      serve: { contextSize: 40_960, trainedContext: 40_960 },
    });
    const below = parseCatalogueEntry(
      entry({ contextSize: 8192, trainedContext: 40_960, contextReason: 'the owner, model-server-memory' }),
      'c.json',
    );
    expect(below).toMatchObject({
      serve: { contextSize: 8192, trainedContext: 40_960, contextReason: 'the owner, model-server-memory' },
    });
  });
});

describe('the shipped catalogue (coding-agent R1, A1)', () => {
  // Each chat entry's trained window as its GGUF's `<architecture>.context_length` states it, read at the pinned
  // revision by an HTTP range over the weights file's header on 2026-11-26 (docs/architecture/models.md#windows).
  const TRAINED: Readonly<Record<string, number>> = {
    // model-builds R18's entry, read at the pinned revision on 2026-11-28: deepseek41.context_length, the API's gguf
    // block (docs/architecture/models.md#windows).
    'deepseek-v4.1-flash-1017-ud-q4_k_xl': 1_048_576,
    'gemma-4-12b-it-q8_0': 262_144,
    // model-ladder R21's candidates, read at the pinned revision on 2026-11-27: gpt-oss.context_length and
    // glm5-next.context_length, each its base's max_position_embeddings (docs/architecture/models.md#windows).
    'glm-5.3-flash-ud-q4_k_xl': 1_048_576,
    'gpt-oss-120b-mxfp4': 131_072,
    'pico-v2-q8_0': 262_144,
    'qwen3-0.6b-q8_0': 40_960,
    'qwen3-1.7b-q8_0': 40_960,
    'qwen3-14b-q4_k_m': 40_960,
    'qwen3-4b-q4_k_m': 40_960,
    'qwen3-8b-q4_k_m': 40_960,
    'qwen3-vl-8b-instruct-q4_k_m': 262_144,
    'qwen3.8-27b-q8_0': 262_144,
  };

  const chatEntries = readdirSync(join(REPO_ROOT, 'catalogue'))
    .filter((f) => f.endsWith('.json'))
    .sort(byCodeUnit)
    .map((f) => parseCatalogueEntry(JSON.parse(readFileSync(join(REPO_ROOT, 'catalogue', f), 'utf8')), f))
    .filter((e) => e.kind === 'chat');

  it('holds exactly the twelve chat entries whose trained windows were read', () => {
    expect(chatEntries.map((e) => e.id)).toEqual(Object.keys(TRAINED).sort(byCodeUnit));
  });

  it.each(Object.entries(TRAINED))('%s records trainedContext %i', (id, trained) => {
    expect(chatEntries.find((e) => e.id === id)?.serve.trainedContext).toBe(trained);
  });

  // The coding ladder's rungs, and DeepSeek, its planned first rung (model-ladder R21, R24), each served at a window of
  // its own by the owner's records model-ladder-windows and model-ladder-window-per-machine (a).
  const CODING_WINDOWS = ['deepseek-v4.1-flash-1017-ud-q4_k_xl', 'gemma-4-12b-it-q8_0', 'gpt-oss-120b-mxfp4'];

  it('serves every entry off the coding ladder at 8,192, below its trained window, its reason the owner record model-server-memory', () => {
    for (const e of chatEntries.filter((c) => !CODING_WINDOWS.includes(c.id))) {
      expect(e.serve.contextSize).toBe(8192);
      expect(e.serve.contextReason).toMatch(/\bmodel-server-memory\b/);
    }
  });

  // docs/plans/model-ladder.md R15's second commit, amended, and R24: the store search (Answered 26, 27) chose 114,688 a
  // slot with the prompt store filled, its four-slot peak 35 GiB (evals/probes/model-ladder-2026-11-26/windows/records-store/),
  // by the owner's records model-ladder-windows and model-ladder-window-per-machine (a).
  it("serves gemma-4-12b-it-q8_0 at the store search's 114,688, its peak 35 GiB, its reason R24's rule and the owner's two records", () => {
    const gemma = chatEntries.find((e) => e.id === 'gemma-4-12b-it-q8_0');
    expect(gemma?.serve.contextSize).toBe(114_688);
    expect(gemma?.serve.residentPeakGiB).toBe(35);
    expect(gemma?.serve.contextReason).toContain('windows/records-store/');
    expect(gemma?.toolCallStart).toBe('<|tool_call>call:');
    expect(gemma?.serve.contextReason).toContain('model-ladder R24');
    expect(gemma?.serve.contextReason).toContain('model-ladder-windows and');
    expect(gemma?.serve.contextReason).toContain('model-ladder-window-per-machine (a)');
  });

  // docs/plans/model-ladder.md R21, R24 and Answered 34: GPT-OSS's store search at its trained 131,072 measured 84 GiB and
  // logged no `making room` line, so its recorded peak is 92 GiB, the store's whole 8 GiB cap added, under the 128 GiB
  // machine's 115.0 (evals/probes/model-ladder-candidates-2026-11-27/records/gpt-oss-120b-mxfp4/records-store/).
  it("serves gpt-oss-120b-mxfp4 at its trained 131,072, its peak 92 GiB, its reason R24's rule, Answered 34 and the owner's two records", () => {
    const e = chatEntries.find((c) => c.id === 'gpt-oss-120b-mxfp4');
    expect(e?.serve.contextSize).toBe(131_072);
    expect(e?.serve.trainedContext).toBe(131_072);
    expect(e?.serve.residentPeakGiB).toBe(92);
    expect(e?.serve.contextReason).toContain('gpt-oss-120b-mxfp4/records-store/');
    expect(e?.serve.contextReason).toContain('model-ladder R24');
    expect(e?.serve.contextReason).toContain('Answered 34');
    expect(e?.serve.contextReason).toContain('model-ladder-window-per-machine (a)');
  });

  // docs/plans/archive/model-builds.md R20: the build notes' 262,144 a slot, below its trained 1,048,576, its peak 294.5 GiB at
  // it by R14 as amended 2026-11-28 (the wired memory the server adds, Answered 25, correcting Answered 23's loss),
  // inside model-ladder R24's 444.0 GiB DeepSeek budget; the window the owner names for it in model-ladder-windows. A
  // larger window is R24's search, model-ladder's, before the ladder lists it.
  const DEEPSEEK_PEAK_GIB = 294.5; // the three measure runs' wired growth, 308,784,720 KiB and the like, R14's rounding (Answered 25)
  it("serves deepseek-v4.1-flash-1017-ud-q4_k_xl at R20's 262,144, its peak 294.5 GiB wired, its reason R20, the measure record and the owner's records", () => {
    const e = chatEntries.find((c) => c.id === 'deepseek-v4.1-flash-1017-ud-q4_k_xl');
    expect(e?.serve).toMatchObject({
      contextSize: 262_144,
      trainedContext: 1_048_576,
      residentPeakGiB: DEEPSEEK_PEAK_GIB,
      readyTimeoutMs: 400_000,
    });
    expect(e?.engine).toBe('llama-cpp-deepseek41-draft');
    expect(e?.serve.contextReason).toContain('model-builds R20');
    expect(e?.serve.contextReason).toContain('records/20261128T150603Z-9886.void/measure/');
    expect(e?.serve.contextReason).toContain('294.5 GiB peak by the wired memory it adds (R14)');
    expect(e?.serve.contextReason).toContain("model-ladder R24's 444.0 GiB");
    expect(e?.serve.contextReason).toContain('model-ladder-windows');
    expect(e?.serve.contextReason).toContain('model-ladder-window-per-machine (a)');
  });

  // docs/plans/model-ladder.md R28, A26 and Answered 39: the coding ladder's first-version rung carries its output
  // figure. The card at the pin states `max_tokens` "≥ 256K", a lower bound and no maximum, so `stated` is null and
  // R28 takes `trainedContext`, 1,048,576; the figure is the smaller of that and the 262,144 slot less one. The owner's
  // 384,000 (model-ladder-windows) is above what one slot holds, so 262,143 is the nearest a slot allows.
  const DEEPSEEK_CARD =
    'https://huggingface.co/unsloth/DeepSeek-V4.1-Flash-1017-GGUF/blob/dfcee0ec8d6b874c6663eca0fc55d90ab32534c8/README.md';
  it('gives deepseek-v4.1-flash-1017-ud-q4_k_xl the output figure 262,143, its slot less one (R28, A26)', () => {
    const e = chatEntries.find((c) => c.id === 'deepseek-v4.1-flash-1017-ud-q4_k_xl');
    expect(e?.serve.output).toEqual({ tokens: 262_143, stated: null, source: DEEPSEEK_CARD, verified: '2026-11-28' });
    const limit = e?.serve.output?.stated ?? e?.serve.trainedContext ?? 0;
    expect(e?.serve.output?.tokens).toBe(Math.min(limit, (e?.serve.contextSize ?? 0) - 1));
    // Window, slots' peak and bounds as A21 measured them: the figure changes none of them.
    expect([e?.serve.contextSize, e?.serve.residentPeakGiB]).toEqual([262_144, DEEPSEEK_PEAK_GIB]);
  });

  // docs/plans/model-ladder.md R21, R27 and Answered 30: the two candidates' pins, read at the source on 2026-11-27;
  // each resident peak is its weights rounded up to a whole GiB and 8 more, an upper bound until its probe measures it.
  it.each([
    [
      'gpt-oss-120b-mxfp4',
      'f59990363fbbb67f01bce03e5e7bf0929e3e320b',
      2,
      63_387_346_208,
      92,
      'apache-2.0',
      '<|channel|>commentary to=functions.',
    ],
    [
      'glm-5.3-flash-ud-q4_k_xl',
      'a38483c8cd5df544f53d70fb281afe97369d5ab6',
      7,
      199_707_321_472,
      194,
      'mit',
      '<tool_call>',
    ],
  ])(
    'pins candidate %s at %s: %i files, %i bytes of weights, peak %i GiB, licence %s, toolCallStart %j',
    (id, revision, count, bytes, peak, licence, start) => {
      const e = chatEntries.find((c) => c.id === id);
      expect(e?.revision).toBe(revision);
      expect(e?.files.length).toBe(count);
      expect(e?.files.filter((f) => f.path.endsWith('.gguf')).reduce((a, f) => a + f.size, 0)).toBe(bytes);
      expect(e?.serve.residentPeakGiB).toBe(peak);
      // An upper bound until its probe measures it (GLM); GPT-OSS's is measured (the case above).
      if (id !== 'gpt-oss-120b-mxfp4') expect(Math.ceil(bytes / 2 ** 30) + 8).toBe(peak);
      expect(e?.license).toEqual({
        id: licence,
        source: `https://huggingface.co/${e?.repo ?? ''}/blob/${revision}/README.md`,
        verified: '2026-11-27',
      });
      expect(e?.toolCallStart).toBe(start);
      expect(e?.serve.output).toBeUndefined();
    },
  );
});

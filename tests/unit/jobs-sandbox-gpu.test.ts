// Step 6's GPU half, its judgement (docs/plans/archive/resource-scheduler.md step 6's last rule): tests/agents/jobs-sandbox-gpu.ts
// on fixed logs, so what the studio run decides about R12 is pinned here before it runs.

import { describe, expect, it } from 'vitest';

import { GPU_HANG, gpuSeconds, gpuVerdict, hangsIn, rateIn } from '../agents/jobs-sandbox-gpu.js';

const LOG = [
  'job 9f3c2a7b1d4e5f60 attempt 1: began 4 seconds of 2048x2048 products on Device(gpu, 0)',
  'gpu server: step 1/4',
  'gpu second 1: 100 products at 1800000001.000',
  'gpu server: step 2/4',
  'gpu second 2: 90 products at 1800000002.000',
  'gpu server: step 3/4',
  'gpu second 3: 40 products at 1800000003.000',
  'gpu server: step 4/4',
  'gpu second 4: 60 products at 1800000004.500',
  '',
].join('\n');

describe('tests/agents/jobs-sandbox-gpu.ts: the GPU half read from its run (step 6)', () => {
  it("reads every second of the job's log, its time and count, and nothing else", () => {
    expect(gpuSeconds(LOG)).toEqual([
      { at: 1_800_000_001, products: 100 },
      { at: 1_800_000_002, products: 90 },
      { at: 1_800_000_003, products: 40 },
      { at: 1_800_000_004.5, products: 60 },
    ]);
  });

  it('refuses a log whose seconds skip one', () => {
    expect(() => gpuSeconds('gpu second 1: 5 products at 1.0\ngpu second 3: 5 products at 3.0\n')).toThrow(
      "the job's log has second 3 after second 1",
    );
  });

  it('takes the mean over the seconds that ended inside the window, its start left out and its end kept', () => {
    const seconds = gpuSeconds(LOG);
    expect(rateIn(seconds, 1_800_000_000, 1_800_000_002)).toBe(95);
    expect(rateIn(seconds, 1_800_000_002, 1_800_000_005)).toBe(50);
    expect(() => rateIn(seconds, 1_800_000_005, 1_800_000_010)).toThrow(
      'no second of the job ended between 1800000005 and 1800000010: no rate to compare',
    );
  });

  it("names each log holding macOS's hang message", () => {
    expect(
      hangsIn([
        { name: 'job-9f3c.log', text: 'gpu server: step 1/4\n' },
        { name: 'model-server-pico-v2-q8_0.log', text: `ggml_metal: error: ${GPU_HANG}\n` },
        { name: 'model-server-qwen3-8b-q4_k_m.log', text: '' },
      ]),
    ).toEqual(['model-server-pico-v2-q8_0.log']);
  });

  it('R12 stands at exactly half the rate alone with no hang', () => {
    expect(gpuVerdict({ aloneRate: 100, besideRate: 50, hangs: [] })).toEqual({ r12Stands: true, reasons: [] });
  });

  it('R12 gains its rule below half the rate alone, or on a hang, each named with its figures', () => {
    expect(gpuVerdict({ aloneRate: 100, besideRate: 49.9, hangs: [] })).toEqual({
      r12Stands: false,
      reasons: ['the rate beside the chat model, 49.9 products a second, is below half the rate alone, 100.0'],
    });
    expect(gpuVerdict({ aloneRate: 100, besideRate: 99, hangs: ['job-9f3c.log', 'model-server-x.log'] })).toEqual({
      r12Stands: false,
      reasons: [`${GPU_HANG} in job-9f3c.log, model-server-x.log`],
    });
  });
});

// A module call's progress (src/daemon/modules/tool-progress.ts; docs/plans/archive/image-generation.md R25, A20): a host
// server's step line read — its end only, a progress bar before it allowed, 1 ≤ step ≤ total, the call it names by its
// tag (or none) — and a call's steps
// published at most one a second on a fake clock, a step inside the second dropped, none once the call has ended.

import { describe, expect, it } from 'vitest';

import {
  CallProgress,
  stepLine,
  TOOL_PROGRESS_MIN_INTERVAL_MS,
  type ProgressFigures,
} from '../../src/daemon/modules/tool-progress.js';

describe('stepLine (R25)', () => {
  it("reads `<env> server: step <i>/<n> call <tag>`, the step, the total and the call's tag, for the line's environment", () => {
    expect(stepLine('images', 'images server: step 3/16 call 4f1c2a9e0b7d')).toStrictEqual({
      step: 3,
      total: 16,
      call: '4f1c2a9e0b7d',
    });
    expect(stepLine('images', 'images server: step 1/1 call call-21')).toStrictEqual({
      step: 1,
      total: 1,
      call: 'call-21',
    });
    expect(stepLine('mesh', 'mesh server: step 50/50 call a.b_c-d')).toStrictEqual({
      step: 50,
      total: 50,
      call: 'a.b_c-d',
    });
  });

  it('reads an untagged step line as one that names no call', () => {
    expect(stepLine('images', 'images server: step 3/16')).toStrictEqual({ step: 3, total: 16, call: undefined });
  });

  it("reads the line's end only: a progress bar's text before it, as diffusers' tqdm leaves it, is allowed", () => {
    expect(
      stepLine(
        'images',
        'Generating:   4%|▍         | 2/50 [00:24<09:36, 12.0s/it]images server: step 3/50 call 4f1c2a9e0b7d',
      ),
    ).toStrictEqual({ step: 3, total: 50, call: '4f1c2a9e0b7d' });
  });

  it('is no step line for another environment, anything after the numbers but one tag, a step of 0 or past its total, or a number of 7 digits', () => {
    expect(
      [
        'o1 server: step 3/16',
        'images server: step 3/16 done',
        'images server: step 3/16 call two words',
        'images server: step 3/16 call ',
        `images server: step 3/16 call ${'a'.repeat(129)}`,
        'images server: step 3/16\r',
        'images server: step 3',
        'images server: step 0/16',
        'images server: step 17/16',
        'images server: step 1/1234567',
        'images server: ru_maxrss 1024',
        'images server: unloaded flux-2-klein-4b, loading z-image-turbo',
        '',
      ].map((line) => stepLine('images', line)),
    ).toEqual(Array.from({ length: 13 }, () => undefined));
  });
});

describe('CallProgress (R25)', () => {
  /** A call begun at 10,000 ms, its rung's estimate `estimate` s, on a clock the test moves, and what it published. */
  const call = (estimate?: number) => {
    const clock = { time: 10_000 };
    const published: ProgressFigures[] = [];
    const progress = new CallProgress(
      10_000,
      estimate,
      () => clock.time,
      (f) => published.push(f),
    );
    return { clock, published, progress };
  };

  it("publishes the first step at once, with the elapsed time, when it came, and the estimate's share of the steps left", () => {
    const { clock, published, progress } = call(48);
    clock.time = 13_500;
    progress.step({ step: 1, total: 16 });
    // 48 s × 15/16.
    expect(published).toStrictEqual([{ step: 1, total: 16, elapsedMs: 3_500, leftMs: 45_000, at: 13_500 }]);
  });

  it('gives no time left at the first step of a call with no estimate, and its share rounded to the ms', () => {
    const none = call();
    none.clock.time = 13_500;
    none.progress.step({ step: 1, total: 16 });
    expect(none.published).toStrictEqual([{ step: 1, total: 16, elapsedMs: 3_500, at: 13_500 }]);
    const thirds = call(10);
    thirds.clock.time = 11_000;
    thirds.progress.step({ step: 1, total: 3 });
    // 10 s × 2/3 = 6,666.67 ms.
    expect(thirds.published).toStrictEqual([{ step: 1, total: 3, elapsedMs: 1_000, leftMs: 6_667, at: 11_000 }]);
  });

  it("measures the rate from the first step, never from the call's start: a 90 s load, then 2 s a step on 50 steps", () => {
    const { clock, published, progress } = call(190);
    clock.time = 100_000;
    progress.step({ step: 1, total: 50 });
    clock.time = 102_000;
    progress.step({ step: 2, total: 50 });
    clock.time = 150_000;
    progress.step({ step: 26, total: 50 });
    clock.time = 198_000;
    progress.step({ step: 50, total: 50 });
    expect(published).toStrictEqual([
      // 190 s × 49/50; not 90 s × 49, which the load time would give.
      { step: 1, total: 50, elapsedMs: 90_000, leftMs: 186_200, at: 100_000 },
      // 2 s since step 1 ÷ 1 step × 48 steps left.
      { step: 2, total: 50, elapsedMs: 92_000, leftMs: 96_000, at: 102_000 },
      // 50 s ÷ 25 steps × 24.
      { step: 26, total: 50, elapsedMs: 140_000, leftMs: 48_000, at: 150_000 },
      { step: 50, total: 50, elapsedMs: 188_000, leftMs: 0, at: 198_000 },
    ]);
  });

  it('measures from the first step it hears, when that is not step 1', () => {
    const { clock, published, progress } = call();
    clock.time = 20_000;
    progress.step({ step: 3, total: 10 });
    clock.time = 24_000;
    progress.step({ step: 5, total: 10 });
    expect(published).toStrictEqual([
      { step: 3, total: 10, elapsedMs: 10_000, at: 20_000 },
      // 4 s ÷ 2 steps × 5 steps left.
      { step: 5, total: 10, elapsedMs: 14_000, leftMs: 10_000, at: 24_000 },
    ]);
  });

  it('publishes at most one a second: a step 999 ms after the last dropped, never sent later; one at 1,000 ms sent', () => {
    expect(TOOL_PROGRESS_MIN_INTERVAL_MS).toBe(1_000);
    const { clock, published, progress } = call();
    clock.time = 11_000;
    progress.step({ step: 1, total: 4 });
    clock.time = 11_999;
    progress.step({ step: 2, total: 4 });
    clock.time = 12_000;
    progress.step({ step: 3, total: 4 });
    clock.time = 12_500;
    progress.step({ step: 4, total: 4 });
    expect(published).toStrictEqual([
      { step: 1, total: 4, elapsedMs: 1_000, at: 11_000 },
      // 1 s since step 1 ÷ 2 steps × 1 step left.
      { step: 3, total: 4, elapsedMs: 2_000, leftMs: 500, at: 12_000 },
    ]);
  });

  it('publishes nothing once the call has ended, however long after', () => {
    const { clock, published, progress } = call();
    clock.time = 11_000;
    progress.step({ step: 1, total: 2 });
    progress.end();
    clock.time = 60_000;
    progress.step({ step: 2, total: 2 });
    expect(published).toStrictEqual([{ step: 1, total: 2, elapsedMs: 1_000, at: 11_000 }]);
  });
});

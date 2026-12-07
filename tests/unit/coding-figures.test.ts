// docs/plans/archive/coding-agent.md R22, A22's rules: the coding recipe's figures worked out from M1's measures by the rule
// each row of The figures names, and R4's check of the silence bounds. Step 8 feeds these the probe folder's records;
// until M1 has run, they are proved on stand-in measures.
import { describe, expect, it } from 'vitest';

import { codingFigures, silenceWithinBounds, type M1Measures } from '../helpers/coding-figures.js';

const M1: M1Measures = {
  sessions: [
    { ms: 400_000, calls: 12, exit: 0 },
    { ms: 610_000, calls: 17, exit: 0 },
    { ms: 520_000, calls: 9, exit: 0 },
  ],
  peakMemoryGiB: 1.6,
  peakCpuCores: 1.2,
  slowestOverExercise: 2.5,
};

describe("the coding recipe's figures from M1 (R22)", () => {
  it('works each figure out by its rule', () => {
    // callLimit: 3 × 17 = 51, up to 60. opencodeBoundMs: 3 × 610,000 × 2.5 = 4,575,000, up to 4,620,000.
    // memoryGiB: 2 × 1.6 = 3.2, up to 4. cpus: 2 × 1.2 = 2.4, up to 3. messageTimeoutMs: the bound + 1,890,000.
    expect(codingFigures(M1)).toEqual({
      callLimit: 60,
      opencodeBoundMs: 4_620_000,
      memoryGiB: 4,
      cpus: 3,
      messageTimeoutMs: 6_510_000,
    });
  });

  // The owner's record model-ladder-opencode-session-under-header-timeout (d), coding-agent Answered 23: the bound is at
  // least the slowest rung's headerTimeout and one call's generation, rounded up to 60,000 ms.
  it('raises opencodeBoundMs to the floor, rounded up to 60,000, where the floor is the larger; else leaves it', () => {
    const one = { ...M1, sessions: [{ ms: 122_016, calls: 12, exit: 0 }], slowestOverExercise: 1 };
    expect(codingFigures(one)).toMatchObject({ opencodeBoundMs: 420_000, messageTimeoutMs: 2_310_000 });
    // Gemma's: 597,000 (592,000 and 5,000) and 24,616 (119,971 less 95,355) is 621,616, up to 660,000.
    expect(codingFigures({ ...one, sessionFloorMs: 621_616 })).toMatchObject({
      opencodeBoundMs: 660_000,
      messageTimeoutMs: 2_550_000,
    });
    expect(codingFigures({ ...one, sessionFloorMs: 360_000 })).toMatchObject({ opencodeBoundMs: 420_000 });
    expect(codingFigures({ ...one, sessionFloorMs: 420_001 })).toMatchObject({ opencodeBoundMs: 480_000 });
  });

  it('keeps each floor and ceiling the rules name: calls at most 1,000, memory at least 2, CPUs from 1 to 4', () => {
    const small = codingFigures({
      ...M1,
      sessions: [{ ms: 10_000, calls: 1, exit: 0 }],
      peakMemoryGiB: 0.3,
      peakCpuCores: 0.1,
      slowestOverExercise: 1,
    });
    expect(small).toEqual({
      callLimit: 10,
      opencodeBoundMs: 60_000,
      memoryGiB: 2,
      cpus: 1,
      messageTimeoutMs: 1_950_000,
    });
    const large = codingFigures({ ...M1, sessions: [{ ms: 60_000, calls: 400, exit: 0 }], peakCpuCores: 3.5 });
    expect([large.callLimit, large.cpus]).toEqual([1_000, 4]);
  });

  it('works the bound out in integers: an exact multiple stays, where a float product would round it up a step', () => {
    // 3 × 600,000 × 1.1 is 1,980,000 exactly (33 steps); as floats it is 1,980,000.0000000002, up to 2,040,000.
    const exact = codingFigures({ ...M1, sessions: [{ ms: 600_000, calls: 1, exit: 0 }], slowestOverExercise: 1.1 });
    expect([exact.opencodeBoundMs, exact.messageTimeoutMs]).toEqual([1_980_000, 3_870_000]);
    // One millisecond more is past the multiple: up a step.
    const past = codingFigures({ ...M1, sessions: [{ ms: 600_001, calls: 1, exit: 0 }], slowestOverExercise: 1.1 });
    expect(past.opencodeBoundMs).toBe(2_040_000);
    // The silences too: 3 × 20,000 × 1.1 is 66,000, within a bound of exactly 66,000.
    const rung = { rung: 'coding:a', firstChunkBoundMs: 66_000, idleBoundMs: 66_000 };
    expect(silenceWithinBounds([{ firstChunkMs: 20_000, longestGapMs: 20_000 }], 1.1, [rung])).toEqual([]);
    expect(silenceWithinBounds([{ firstChunkMs: 20_001, longestGapMs: 20_000 }], 1.1, [rung])).toEqual([
      "coding:a: its first-chunk bound 66000 ms is below 66004 ms, three times M1's longest wait for a first chunk, scaled",
    ]);
  });

  it('stops step 8 when the memory figure is above 8 GiB, naming it', () => {
    expect(() => codingFigures({ ...M1, peakMemoryGiB: 4.01 })).toThrow(
      'folderTask.memoryGiB would be 9 (twice the peak 4.01 GiB, rounded up), above R14 range of 2 to 8: step 8 stops (docs/plans/archive/coding-agent.md R22)',
    );
    expect(codingFigures({ ...M1, peakMemoryGiB: 4 }).memoryGiB).toBe(8);
  });

  it('refuses measures with no session, naming the record', () => {
    expect(() => codingFigures({ ...M1, sessions: [] })).toThrow(
      "M1's record holds no session: no figure can be worked out (docs/plans/archive/coding-agent.md R22)",
    );
  });
});

describe("R4's check of the silence bounds from M1's calls (R22, A22)", () => {
  const calls = [
    { firstChunkMs: 9_000, longestGapMs: 3_000 },
    { firstChunkMs: 12_000, longestGapMs: 4_000 },
  ];

  it('holds when three times the longest wait and gap, scaled, are within every entered rung', () => {
    // 3 × 12,000 × 2.5 = 90,000 ≤ 102,000; 3 × 4,000 × 2.5 = 30,000 ≤ 33,000.
    expect(
      silenceWithinBounds(calls, 2.5, [
        { rung: 'coding:a', firstChunkBoundMs: 102_000, idleBoundMs: 33_000 },
        { rung: 'coding:b', firstChunkBoundMs: 200_000, idleBoundMs: 60_000 },
      ]),
    ).toEqual([]);
  });

  it("names each rung whose bound is below its scaled figure, which returns the plan to draft for that entry's bounds", () => {
    expect(
      silenceWithinBounds(calls, 2.5, [
        { rung: 'coding:a', firstChunkBoundMs: 89_999, idleBoundMs: 33_000 },
        { rung: 'coding:b', firstChunkBoundMs: 102_000, idleBoundMs: 29_999 },
      ]),
    ).toEqual([
      "coding:a: its first-chunk bound 89999 ms is below 90000 ms, three times M1's longest wait for a first chunk, scaled",
      "coding:b: its idle bound 29999 ms is below 30000 ms, three times M1's longest gap between chunks, scaled",
    ]);
  });
});

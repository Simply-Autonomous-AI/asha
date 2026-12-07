// docs/plans/archive/coding-agent.md A22 (R22, R4, R14): the shipped recipes/coding.json against the probe folders' records —
// M1's (evals/probes/coding-agent-2026-11-27/m1/records/run1/m1.json), each entered rung's 12,000-token call from its
// store search (model-ladder's windows/records-store/ and the candidates' records-store/), the rungs' entries and the
// gateway's bounds. Each figure is the rule's result (tests/helpers/coding-figures.ts), with R22's session floor, the
// owner's record model-ladder-opencode-session-under-header-timeout (d) (coding-agent Answered 23). The records are
// read as their copies under tests/fixtures/probes/ (tests/fixtures/README.md; oss-release R12); the plan's own figures
// table is checked by the internal tests/unit/coding-recipe-plan.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { CHAT_IDLE_BOUND_MS, CHAT_QUEUE_BOUND_MS } from '../../src/daemon/model-gateway/index.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { LOOP_SILENCE_MARGIN_MS } from '../../src/shared/protocol.js';
import { codingFigures, silenceWithinBounds } from '../helpers/coding-figures.js';

const ROOT = join(import.meta.dirname, '..', '..');
const json = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
/** The exercise model, whose E1 call the ratio's denominator is (R22). */
const EXERCISE = 'gemma-4-12b-it-q8_0';
/** Each entered rung's store search, whose chosen.json names its 12,000-token call's timings. */
const STORE: Record<string, string> = {
  'gemma-4-12b-it-q8_0': 'tests/fixtures/probes/model-ladder-2026-11-26/windows/records-store',
  'gpt-oss-120b-mxfp4':
    'tests/fixtures/probes/model-ladder-candidates-2026-11-27/records/gpt-oss-120b-mxfp4/records-store',
  'deepseek-v4.1-flash-1017-ud-q4_k_xl':
    'tests/fixtures/probes/model-ladder-candidates-2026-11-27/records/deepseek-v4.1-flash-1017-ud-q4_k_xl/records-store',
};
/**
 * A rung whose search chose no window, its call read from the one window named here: DeepSeek's 262,144, the owner's
 * setting, void by ps RSS alone, which cannot see its mmapped weights (model-ladder Answered 38 (3), 41).
 */
const CALL_WINDOW: Record<string, number> = { 'deepseek-v4.1-flash-1017-ud-q4_k_xl': 262_144 };
/**
 * The figures before the ladder became DeepSeek's alone: none below them until step 11 observes a member session on the
 * rung (the lead's call, coding-team Answered 64; the owner's rule of 2026-11-18, never tight).
 */
const FLOOR_AT_HEAD = { callLimit: 40, opencodeBoundMs: 660_000, memoryGiB: 2, cpus: 3, messageTimeoutMs: 2_550_000 };

interface Call {
  readonly firstChunkMs: number;
  readonly endMs: number;
}
interface M1 {
  readonly sessions: { readonly ms: number; readonly calls: number; readonly exit: number | null }[];
  readonly calls: { readonly firstChunkMs: number; readonly longestGapMs: number }[];
  readonly tools: string[];
  readonly peakMemoryGiB: number;
  readonly peakCpuCores: number;
}

const recipe = json('recipes/coding.json');
const ladder = json('ladders/coding.json') as { rungs: { model: string }[] };
const m1 = json('tests/fixtures/probes/coding-agent-2026-11-27/m1/records/run1/m1.json') as unknown as M1;

/** A rung's 12,000-token call alone, from its store search's chosen window. */
function e1Call(model: string): Call {
  const dir = STORE[model];
  if (dir === undefined) throw new Error(`rung ${model} has no store search named here`);
  const chosen = (json(join(dir, 'chosen.json')) as { chosen: { timings: string } | null }).chosen;
  const window = CALL_WINDOW[model];
  const timings = chosen?.timings ?? (window === undefined ? undefined : `window-${String(window)}-timings.jsonl`);
  if (timings === undefined) throw new Error(`rung ${model}'s store search chose no window and none is named here`);
  const line = readFileSync(join(ROOT, dir, timings), 'utf8').split('\n')[0] ?? '';
  return JSON.parse(line) as Call;
}

/** A rung's two silence bounds: its entry's own, else the gateway's. */
function bounds(model: string): { rung: string; firstChunkBoundMs: number; idleBoundMs: number } {
  const serve = json(`catalogue/${model}.json`).serve as { firstChunkBoundMs?: number; idleBoundMs?: number };
  return {
    rung: model,
    firstChunkBoundMs: serve.firstChunkBoundMs ?? CHAT_QUEUE_BOUND_MS,
    idleBoundMs: serve.idleBoundMs ?? CHAT_IDLE_BOUND_MS,
  };
}

const rungs = ladder.rungs.map((r) => r.model);
const exerciseMs = e1Call(EXERCISE).endMs;
const slowestOverExercise = Math.max(...rungs.map((m) => e1Call(m).endMs / exerciseMs));
/** R22's floor: the largest of each rung's headerTimeout and its one call's generation (its call less its first chunk). */
const sessionFloorMs = Math.max(
  ...rungs.map(
    (m) => bounds(m).firstChunkBoundMs + LOOP_SILENCE_MARGIN_MS + (e1Call(m).endMs - e1Call(m).firstChunkMs),
  ),
);

describe('recipes/coding.json against the records (coding-agent A22)', () => {
  it('names the coding image and ladder, and no chatTimeoutMs or maxTokens (R4, R14, model-ladder R28)', () => {
    expect([recipe.image, recipe.modelLadder, 'model' in recipe]).toEqual(['coding', 'coding', false]);
    expect('chatTimeoutMs' in recipe).toBe(false);
    expect('maxTokens' in recipe).toBe(false);
  });

  it("reads DeepSeek's call over Gemma's, 164,404 over 119,971 ms, and its floor 242,167 (model-ladder Answered 37: the one rung)", () => {
    expect(rungs).toEqual(['deepseek-v4.1-flash-1017-ud-q4_k_xl']);
    expect(slowestOverExercise).toBeCloseTo(1.370_364_504_755_316, 12);
    expect(sessionFloorMs).toBe(102_000 + 5_000 + (164_404 - 29_237));
  });

  it("carries each figure its rule gives from M1 with the floor, none below HEAD's (Answered 64): 40, 660,000, 2, 3 and 2,550,000", () => {
    const rule = codingFigures({ ...m1, slowestOverExercise, sessionFloorMs });
    expect(rule).toEqual({
      callLimit: 40,
      opencodeBoundMs: 540_000,
      memoryGiB: 2,
      cpus: 3,
      messageTimeoutMs: 2_430_000,
    });
    const figures = {
      callLimit: Math.max(rule.callLimit, FLOOR_AT_HEAD.callLimit),
      opencodeBoundMs: Math.max(rule.opencodeBoundMs, FLOOR_AT_HEAD.opencodeBoundMs),
      memoryGiB: Math.max(rule.memoryGiB, FLOOR_AT_HEAD.memoryGiB),
      cpus: Math.max(rule.cpus, FLOOR_AT_HEAD.cpus),
      messageTimeoutMs: Math.max(rule.messageTimeoutMs, FLOOR_AT_HEAD.messageTimeoutMs),
    };
    expect(figures).toEqual(FLOOR_AT_HEAD);
    expect({ folderTask: recipe.folderTask, messageTimeoutMs: recipe.messageTimeoutMs }).toEqual({
      folderTask: {
        callLimit: figures.callLimit,
        opencodeBoundMs: figures.opencodeBoundMs,
        memoryGiB: figures.memoryGiB,
        cpus: figures.cpus,
      },
      messageTimeoutMs: figures.messageTimeoutMs,
    });
  });

  it("gives M1's tools as R7's seven, the coding image's loop tools", () => {
    const image = json('images/coding/image.json') as { loopTools: { name: string }[] };
    expect(m1.tools).toEqual(image.loopTools.map((t) => t.name).sort(byCodeUnit));
    expect(m1.tools).toHaveLength(7);
  });

  it("holds R4's check: three times M1's longest wait and gap, scaled, within every entered rung's bounds", () => {
    expect(silenceWithinBounds(m1.calls, slowestOverExercise, rungs.map(bounds))).toEqual([]);
  });
});

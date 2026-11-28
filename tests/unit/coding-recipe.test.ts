// docs/plans/coding-agent.md A22 (R22, R4, R14): the shipped recipes/coding.json against the probe folders' records —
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
};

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
  const chosen = (json(join(dir, 'chosen.json')) as { chosen: { timings: string } }).chosen;
  const line = readFileSync(join(ROOT, dir, chosen.timings), 'utf8').split('\n')[0] ?? '';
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

  it("reads the ratio 1 (Gemma the slowest rung) and the floor from Gemma's 597,000 and 24,616 ms", () => {
    expect(rungs).toEqual(['gpt-oss-120b-mxfp4', 'gemma-4-12b-it-q8_0']);
    expect(slowestOverExercise).toBe(1);
    expect(sessionFloorMs).toBe(621_616);
  });

  it('carries each figure its rule gives from M1 with the floor: 40, 660,000, 2, 3 and 2,550,000', () => {
    const figures = codingFigures({ ...m1, slowestOverExercise, sessionFloorMs });
    expect(figures).toEqual({
      callLimit: 40,
      opencodeBoundMs: 660_000,
      memoryGiB: 2,
      cpus: 3,
      messageTimeoutMs: 2_550_000,
    });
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

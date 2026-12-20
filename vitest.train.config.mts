import { defineConfig } from 'vitest/config';

// The model training pack's model-loading blocks (docs/plans/archive/model-training-team.md step 6; Answered 92): each block of
// the `train` environment run on a synthetic model of its base's architecture, under that environment's own Python
// (tests/helpers/train-python.ts), with MLX on the GPU. `npm run test:train`, on the studio alone, under its GPU lock
// (rules/gate-and-tests.md, "Model-loading runs on the studio") — never on the dev Mac, and no gate step runs it. No daemon,
// no container and no network: a block is job.py in a job folder (tests/helpers/model-training-block-run.ts), so this
// config takes neither the agent-suite lock nor the host cache.
export default defineConfig({
  test: {
    include: ['tests/train/**/*.test.ts'],
    globalSetup: ['tests/helpers/run-temp.global.ts'],
    // One file at a time: each loads models on the one GPU.
    fileParallelism: false,
  },
});

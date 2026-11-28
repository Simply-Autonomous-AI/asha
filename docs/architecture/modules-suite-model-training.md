---
title: Module · suite_model_training
description: The model training team's twin — the director's image and team, one job-only host environment whose blocks answer from a fixture table, and eleven scripted members, so a whole run is tested with no training and no model call.
---

# suite_model_training

The test-only twin of the model training team (`docs/plans/model-training-team.md`, its build notes "Tests and the twin"; Answered 32, 33, 53, 60 to 62): the director's own image and team, with every block and every model member a stand-in, so the suite can run the director's turns whole on a real daemon.

> [!SUMMARY]
> - One `host` environment, `twin` (Python 3.14), that runs only jobs: `job: {entry: "python/twin/blocks.py"}`, no server, and `suite_jobs`' lock that pins nothing, so the two share one venv and nothing is downloaded (Answered 33).
> - The 19 block commands, `inspect` to `card`, each declaring exactly the arguments the director passes (`BLOCK_ARGUMENTS`, Answered 50) but `quantise`, which takes no engine tool because it converts nothing (Answered 62). Each job is answered from `python/twin/blocks.json`: the case is the one the twin suite names in the environment's work folder (`case.json`), and the row the first of that case matching the job's command, its place among the case's jobs of that command, its attempt and a text of its `args.json`; a row may hold, fail, write files, copy a hosted file, and writes `out/twin.json` and `out/result.json` last (Answered 61).
> - Twelve members: `director` on `images/model-training-director` (`selfDelivery`, `datasets`, `messageTimeoutMs` 262,800,000, the 19 commands), and the eleven model members on the test-only scripted image `images/suite-model-training-members`, each answering from `answers.md` by its case, iteration and try (Answered 53). Every recipe names `qwen3-8b-q4_k_m`, which a launch serves and nothing calls.
> - `runModels` gives the director the run-model routes for `quantise`'s files, as `qwen3-8b-q4_k_m`: the director's `image.json` says `"runModels": true`, so a pack that does not hold the image may name it (Answered 60).
> - The team takes a data folder, persists its files, resumes the director with `continue`, and declares R29's four spaces and R25's allowance. Never shipped in a release tarball (`modules/suite_` is on the release guard's test-only list).
> - Costs nothing: `cost: {model: "local"}`; no approval is recorded, and none is needed.
> - **Not built yet:** the agent suite and every case's rows, which wait on the director's turns, and the `served` case's hosted entry.

The unit suite's [`model-training-twin.test.ts`](../../tests/unit/model-training-twin.test.ts) reads the pack and runs its blocks without a daemon.

Its cost is `local` — every model is served on the host, every command runs on this machine — so it states no approval, because none is needed.

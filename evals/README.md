# Evals

Each folder here is one eval: its cases, its scorer and its committed results under `results/`. A model ladder
(`ladders/<id>.json`) names one by its `eval`, and a rung that has passed names its record under that eval's
`results/` ([model-ladder](../docs/plans/archive/model-ladder.md) R1, R3, R14).

A release ships only what a shipped ladder's load reads, so that an installation checks a rung as this repository
does: every file of the eval but its `results/`, each passed rung's record, and its check record when there is one
(`tools/release/ladder-evals.mts`; `docs/plans/chat.md` R269). The rest of `evals/` stays in the repository, and this
note ships so that the folder is in every release.

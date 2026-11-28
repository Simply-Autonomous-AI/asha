# Adversarial Code Review Workflows

Two complementary agentic workflows that hand off to each other in a loop, for **general code reviews** (not just unit tests) in any language and framework:

| Workflow | Who runs it | What it produces |
|---|---|---|
| [`code-review-review.md`](./code-review-review.md) | A **fresh, isolated reviewer agent** each time | `report.html` (opened in the browser) and `findings.json` — a pass/fail verdict for every source file against the review gates, and every issue found |
| [`code-review-update.md`](./code-review-update.md) | The **updater** — the agent you start | Fixes for every finding, a commit per round, `report.html` + `update.json` for the round (opened in the browser), then a hand-off to a new reviewer |

Both are plain instructions for an AI agent; there is no executable program. The updater drives the loop and starts each reviewer as a new isolated agent. `code-review-review.md` is the short review a code change gets before it is done; `code-review-update.md` is the long loop, deferred to a time convenient for the system owner (AGENTS.md §5, `D167` in `docs/plans/debt.md`).

## Running them

In Claude Code, from the repository root:

```
> Follow sdlc/code-review/code-review-update.md with target . and scope <changed paths>
```

or, for a read-only verdict and no fixes:

```
> Follow sdlc/code-review/code-review-review.md with target . and scope <changed paths>
```

Add any optional inputs (e.g. `scope src/`) in the same sentence. See each workflow for a full list of inputs.

Before an update run, ensure the target's dependencies are installed and, with committing on (the default), that the tree has no tracked change outside `.qa/` (the updater commits its own changes only; untracked files are left alone and never count).

## The review gates

The reviewer checks each source file against the following six quality gates, in order. A cell (file, gate) ends **PASS** or **FAIL**; un-answered cells are **UNCHECKED**, which makes the review **INCOMPLETE**.

| # | Gate | Pass condition |
|---|---|---|
| 1 | **Static analysis** | No lint, type-check or static-analysis errors. The tool must run and produce results; if the tool is missing or broken the gate fails for every file. |
| 2 | **Test coverage** | The file is covered by unit/integration tests meeting the project’s coverage thresholds (default line 95 % / branch 75 %). Measured, not judged. |
| 3 | **Design consistency** | The file follows the repository’s architectural guidelines (e.g. layering, dependency direction, naming conventions). |
| 4 | **Security hygiene** | No obvious security anti-patterns (hard-coded secrets, unsafe deserialization, SQL injection, etc.). |
| 5 | **Documentation** | No doc misleads about the code, and every behaviour the change adds is in the appropriate Markdown docs. A missing or badly worded doc comment is a low finding. |
| 6 | **Reliability** | The code passes all existing tests on repeated runs, with no flaky behaviour. |

A **high** or **medium** finding on any gate makes the cell FAIL. Low findings are reported but do not cause a FAIL; the updater fixes every high and medium and defers every open low to the debt register, `docs/plans/debt.md` (the owner's rule, AGENTS.md §5).

## Output

```
<repo>/.qa/code-review/<UTC timestamp>/
  round-1/review/report.html
  round-1/review/findings.json
  round-1/review/evidence/
  round-1/review/scratch/
  round-1/update/report.html
  round-1/update/update.json
  round-1/update/evidence/
  round-1/update/scratch/
  round-2/review/…
```

All temporary files live under `scratch/` and are deleted after each step.

## Loop termination statuses

| Status | Meaning |
|---|---|
| **converged** | A fresh review passed every gate, and the updater's check of that PASS held: written by the reviewer started for the round (its nonce), at HEAD, over the run's whole scope, with no tracked change beyond the run's own (`dirtyPaths`) — and it left no open finding. |
| **converged with N lows deferred (debt <id>)** | The same, but the PASS left open lows, each registered in that debt entry in the run's last commit — and, when it also left findings outside a delta review's changed lines, "converged with N lows and K out-of-delta findings deferred (debt <id>)". Reported in those words, never as a plain PASS. |
| **awaiting owner** | Review passed but owner questions remain (e.g. product decisions). |
| **capped at round N with M mediums and L lows deferred (debt <id>)** | Round `maxRounds` (3 by default) was reached without a PASS that holds: its highs and hard-floor findings were fixed, its other mediums and its lows registered in that debt entry, and no fresh review followed (the owner, 2026-11-03). Never reported as converged; it completes the change. |
| **not converged** | The cap was reached with a cell left unchecked; or a PASS failed its check only because tracked files outside the run changed. The report names the cells or the paths. |

---

The two workflows together implement an **adversarial code-review loop**: a fresh reviewer finds problems, the updater fixes them, and the cycle repeats until the code meets all quality gates or the round cap (3 by default) is reached. From round 2 each review is a delta review of the previous round's changes.

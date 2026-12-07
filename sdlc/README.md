# sdlc — agentic review workflows

The adversarial reviews (PRINCIPLES §18) for code, as instructions an AI agent
follows; there is no program. **Open them only when a change touches code**
([AGENTS.md](../AGENTS.md) §5) — they stay out of the guidance every session
loads.

| Workflow | Run it to |
|---|---|
| [`code-review/code-review-update.md`](code-review/code-review-update.md) | Loop until the code passes, at most 3 rounds: a fresh, isolated reviewer → fix every finding → commit → a new reviewer of what changed. Gates: static analysis, coverage, design, security, documentation, reliability. |
| [`code-review/code-review-review.md`](code-review/code-review-review.md) | Get one read-only verdict on the code; no fixes. |
| [`unit-tests/unit-tests-update.md`](unit-tests/unit-tests-update.md) | The same loop for unit tests. Gates: coverage, assertion depth, mock interactions, latency, semantic correctness, reliability. |
| [`unit-tests/unit-tests-review.md`](unit-tests/unit-tests-review.md) | Get one read-only verdict on the unit tests; no fixes. |

## When a review is required, and when it is done

*(The owner, 2026-10-11; amended 2026-10-12: the workflows live in this repo,
and reviews are agentic workflows, not human reviews. Moved here from AGENTS.md
§5 on 2026-10-24, which keeps the rule in brief, so that only a session that
changes code reads the detail. Amended 2026-11-06: a short review comes before
the change is done, the long loops when the system owner runs them.)* A change
that touches code — anything under
`src/`, `images/`, `harness-images/`, `modules/`, `portal/`, `decider/`,
`tools/`, `tests/` or `evals/`, the `asha` launcher, or the build and test
config (`package.json`, `tsconfig*.json`, `vitest*.mts`) — is done when the gate
is green and a **short review** has run: one round of
`code-review/code-review-review.md`, and of `unit-tests/unit-tests-review.md`
when `tests/unit/` changed, with every high and medium it finds fixed and every
low deferred as debt. A change to docs, plans, decisions, guidance or data
(`catalogue/`, `recipes/`, `teams/`) alone gets the one-round review of
PRINCIPLES §18 instead, and **opens none of the workflow files**: they load only
when code changes.

- **Short review**, before a code change is done:
  > Follow `sdlc/code-review/code-review-review.md` with target `.` and scope `<changed paths>`
- **Short unit-test review**, when the change touches `tests/unit/`:
  > Follow `sdlc/unit-tests/unit-tests-review.md` with target `.` and scope `<changed test files>`
- **The long loops are deferred** (the owner, 2026-11-06: *"defer the long code
  reviews to whenever it is convenient for the system owner. Short code review
  skill reviews are fine to start with."*): the two update workflows — the
  multi-round loops the bullets below describe — are not run before a change is
  reported done. `npm run reviews:owed` lists, from git, every code commit
  whose long runs are not yet made, with its paths and the loops it owes (the
  debt register's entry for deferred reviews, `D167` in `docs/plans/debt.md`);
  the owner takes a run up when convenient, and its outcome (converged, capped
  or not converged) is recorded in `long-reviews.json` here, in a line in
  `D167`, and in the debt it opens.
- **Long code review**, when a deferred run is taken up:
  > Follow `sdlc/code-review/code-review-update.md` with target `.` and scope `<changed paths>`
- **Long unit-test review**, when a deferred run is taken up and the change touches `tests/unit/`:
  > Follow `sdlc/unit-tests/unit-tests-update.md` with target `.` and scope `<changed test files>`
- **Isolation is of context, not of checkout:** each reviewer is a fresh agent
  given only its inputs; the updater fixes and commits on `main`, in this
  checkout, as the one writer (AGENTS.md §3).
- **A long run follows the short review's findings**, the rest of this section
  describing it from there: the short review's highs and mediums are fixed
  first, then the loop below begins its rounds over the scope.
- **Converged** means a fresh review whose verdict is PASS — every package check
  and every cell; INCOMPLETE is not converged. `npm run check` does not run the
  review, so a green gate alone is not done.
- **At most three rounds, delta reviews after the first** (the owner,
  2026-11-03: *"I'm concerned that our principle/guidance for adversarial
  reviews is cycling too much and nit picking issues. Is there a way we can make
  it more efficient and/or cap its attempts/cycles at 3?"*, then *"Ok, make
  those changes."*). Round 1 reviews the whole scope; rounds 2 and 3 review what
  changed since the last complete review (`since`), an issue in unchanged code
  keeping its severity but marked `outsideDelta`, deferred to debt rather than
  failing a cell, unless it is at the hard floor. A loop that reaches round 3
  without a PASS fixes that round's highs and hard-floor findings, defers its
  other mediums with its lows, and stops **capped at round 3 with M mediums and
  L lows deferred (debt <id>)** — done for AGENTS.md §5, never called
  converged; a cap reached with a cell unchecked is **not converged**. A
  missing or badly worded doc comment is low; a doc that misleads, or a new
  behaviour no doc describes, stays medium. The data behind it, run
  `20261103T112351Z`: six rounds over a scope of eight files and then nine (one
  added in round 2), round 5 raising 23 mediums, most in code no round had
  changed.
- **Highs and mediums fixed, lows deferred** (the owner, 2026-10-16: *"Just deal
  with the high and medium priority code review issues. We'll defer low to
  later."*): in both loops every open high and medium finding is fixed, refuted
  or blocked — but for the last round's mediums, deferred at the cap — and every open low is registered in `docs/plans/debt.md` in the
  round's commit, naming the round's findings file — its outcome `deferred`,
  with that debt id. A run whose last review leaves only deferred lows is
  reported "converged with N lows deferred (debt <id>)", never as a PASS.
- For a read-only verdict, with no fixes: `code-review-review.md` or
  `unit-tests-review.md` in the same folders, with the same inputs.
- **The reviews' coverage bar** (95 % of lines, 75 % of branches) holds product
  code as `npm run test:coverage` measures it: `src/` and `images/`, counting
  every unit test, in a scoped review too (the owner, 2026-10-23, record
  `scoped-review-coverage-measure`). Tools and
  test helpers keep their decisions in plain functions with exact tests (the
  owner, 2026-10-17, record `review-coverage-scope`).

## Status

**Status (2026-11-06):** amended 2026-11-06 by the owner's rule that a short review comes before a change is done and the long loops are deferred to a time convenient for the owner (above); `D167` in `docs/plans/debt.md` holds what is deferred, listed since 2026-12-06 by `npm run reviews:owed`. **Status (2026-11-03):** amended 2026-11-03 by the owner's round cap and delta reviews (above). **Status (2026-10-23):** in use since it was copied in, 2026-10-12. Both update
workflows were amended 2026-10-23, after a run by a local open-weight model
broke the rules they now state: their ground rules, a cold model's warm-up in
the preflight, Step 3's check of a PASS, the fix step, integration in a clean
checkout with long commands bounded, and counts by command. Amended again the
same day by that change's one-round review: the break-and-restore proof that a
new test can fail allowed, a dirty tree defined (tracked changes only) and a
PASS's author checked by a nonce, the clean worktree spelled out, deferred lows
an outcome (the owner's rule, AGENTS.md §5), and the warm-up given bounds of its
own. The unit-test review's coverage step was amended the same day from the
owner's answer to record `scoped-review-coverage-measure`: every unit test
counts toward a file's coverage, in a scoped review too, the in-scope figure
shown beside it as context, and only in-scope tests' outcomes judged. Both update workflows' deferral of the lows was amended the same day by the one-round review of `4a4d532e`: a low counts as already fixed only as the code at HEAD shows, every commit's whole message searched, since that change registered three lows commits had fixed without naming them; round 3 of run `20261023T015843Z` verifies it.

Each folder's README has its gates, inputs and output layout. Runs write to
`.qa/<workflow>/<UTC timestamp>/`, which the workflows add to
`.git/info/exclude`.

**Running a loop in opencode.** The workflows ask only that the agent can read
files, run commands and start a fresh sub-agent, so they run unchanged in
opencode with a local open-weight model. Start one session per loop with the
hand-off line alone as its prompt, standard input closed (an open one leaves
`opencode run` waiting for input: v2.0.32, 2026-10-22) and a wall-clock bound around it, after a
one-line request that shows the model answering:

```sh
timeout <seconds> opencode run --standalone --auto -m <provider>/<model> \
  "Follow sdlc/code-review/code-review-update.md with target . and scope <paths>" < /dev/null
```

`timeout` is GNU coreutils' (on macOS, from Homebrew). One such run, on
2026-10-23, is recorded in
`evals/probes/opencode-loop-2026-10-23/` (its README, the command, the
prompt, the review's findings file and the session's timeline):
the review half worked as written; the fix half ended in transport time-outs to
a model on another machine, so it is unproven until run again on a steady
network.

**One fix per session, for a local model.** The owner, 2026-10-18: self-hosted
models "do not do well when executing on more than one fix at a time - once
their updater session contexts get large, they have errors on the server and
fail". So each problem a review found is to be fixed in a new session, which
then shuts down, before the next review.

- **Where the command above falls short.** It runs the whole loop in one
  session, so it does not yet meet this.
- **How the workflows can meet it.** Both update workflows let the updater give
  work to helper agents (code-review-update Step 4; unit-tests-update Step 4).
  Give each finding, or one file's few, to a fresh helper, and keep only its
  report.
- **What such a loop uses.** A loop that improves this repository uses no part
  of the product: not `./asha`, not a recipe. The owner, the same day: "Keep a
  separation of concern between the SDLC processes for the repo and the
  product represented by the repo."

**The first per-fix driver.** It was written on 2026-10-18 and never finished
or committed; it was deleted on 2026-10-24. A next attempt should avoid its
defects:

- It took finding ids from `packageChecks`, not from the open high and medium
  entries of `findings[]`.
- It staged every modified file (`git add -u`), not only the fix's.
- It ran each model session with no time bound and with standard input open.
- It stopped after one fix, at an unconditional `break`.
- It named a model other than the one asked for (`glm-5.3-flash:q4_k_xl`), in a
  recipe for an unpinned model, which broke the gate.

**Changing a workflow.** A workflow is plain instructions, self-contained in its
folder: it may use the files beside it, the `unit-tests/` report conventions,
and start another workflow in `sdlc/` in a fresh agent — nothing else. Name tools as
examples, never as a whitelist. A reviewer that must judge independently starts
as a new agent with only its inputs. Check every rule a change adds or alters
against PRINCIPLES.md, the checklists in `docs/project/workflows.md`, the
workflow's own other steps and its folder's README; check that every rule it
cites is written in this repository, and that every check it adds reads a value
a command or a hand-off file (`findings.json`, `update.json`) holds at that
step. A workflow rule that forbids what a principle requires, or checks what
nothing records, is a defect (added 2026-10-23: 5fab2cb6 forbade every edit
that breaks code, though proving a new test can fail, PRINCIPLES §3, needs one;
cited a deferral rule no file held; checked a PASS's author, which no file
recorded; and counted over an `update.json` written after the commit). Verify a change by running it for
real on a small target and reading what it wrote (PRINCIPLES §14), and name
that run's root (`.qa/<workflow>/<UTC timestamp>`), one per workflow the change
alters, in the commit message. When the runs must use the committed change, the
commit names the runs that will verify it, and a follow-up commit names their
roots before the change is called done (added 2026-10-23: 5fab2cb6 amended both
update workflows and named no run).

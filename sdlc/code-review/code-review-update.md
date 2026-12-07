---
name: code-review-update
description: Loop until the code of a package passes all six adversarial review gates – hand the code to a fresh, isolated code-review-review agent, fix every finding in its report, prove the suite green, commit, publish an update report, and hand off to a new reviewer, round after round, until a fresh review passes every gate or the round cap (at most 3) is reached. Any language, any framework.
---

# Code-review update

You are the **updater**. You bring the source code of one project folder or package up to the bar defined in [`code-review-review.md`](./code-review-review.md), in rounds:

```
 ┌──────────────────────────────────────────────────────────────────────┐
 │  fresh reviewer (isolated) → report.html + findings.json           │
 │        ↓                                                             │
 │  you: fix every finding      → arbiter for disputes  → suite green │
 │        ↓                                                             │
 │  commit → update report (opened) → hand off to a NEW reviewer ───┘
 └─ stop when a fresh review passes every gate, or after round maxRounds (3)
```

**Keep the loop running until a fresh review passes every gate** — every package check and every (file, gate) cell PASS — **or round `maxRounds` (at most 3) has been fixed and committed** (Step 3). Do not stop between rounds to report, summarize or ask whether to continue: each update report is published and the next reviewer is started in the same breath. The only pause is for an owner decision a finding genuinely needs (step 4, *Blocked*); once it is answered, carry on.

The reviewer is never you, and never the same reviewer twice: each round's review is done by a new agent that knows nothing of earlier rounds except the settled rulings and open owner questions you pass it, and — from round 2 — the commit the previous review read (`since`). That is what makes each report an independent check of the code as it now stands.

**The round cap and the delta review** *(the owner, 2026-11-03: "I'm concerned that our principle/guidance for adversarial reviews is cycling too much and nit picking issues. Is there a way we can make it more efficient and/or cap its attempts/cycles at 3?" — and, on the proposal below, "Ok, make those changes.")*. Runs of six rounds and more had kept a near-constant scope while each fresh reviewer re-read every file whole, so a late round found, in code no round had changed, issues earlier reviewers had passed (run `20261103T112351Z`'s round 5: 23 mediums, 12 of them documentation). So:

- **At most `maxRounds` rounds, never more than 3.** The last round fixes its highs and hard-floor findings and defers its other mediums with its lows (Step 3); no fresh review follows it, so the debt entry lists its fixes as not re-reviewed.
- **Round 1 reviews the whole scope; every later round is a delta review** of what changed since the last complete review (Step 2, `since`) — the fixes made since. A judged issue in code unchanged since then keeps its severity but is marked `outsideDelta`: it fails no cell and goes to debt, not to another round, unless it is at the hard floor (ground rules). Measured gates (static analysis, coverage, test runs) still hold the whole scope.
- **A doc comment that is missing or could be worded better is low;** a doc that says something the code does not do, so that a reader acting on it would go wrong, or a behaviour the change adds that no doc describes (PRINCIPLES §15), stays medium (`code-review-review.md`, Step 4).

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `target` | *required* | The project folder or package. |
| `scope` | whole target | Limit the reviews to these source files or directories (relative to the target). |
| `maxRounds` | `3` | The last round: its review is answered (Step 3, *the round cap*) and the loop stops, with no fresh review after it. It may be lowered, never raised above 3 (the owner, 2026-12-05: *"All such reviews should be capped at 3 iterations."*). |
| `commit` | yes | Commit each green round. With `no`, run on a dirty tree and commit nothing. |
| `gateCommand` | none | An extra command that must pass before a round is committed (e.g. `npm run lint`). |
| `openBrowser` | yes | Open every report when it is written. |
| `settledRulings` | none | Findings from earlier rounds that have been adjudicated (refuted or accepted). |
| `ownerQuestions` | none | Owner-level questions that remain unanswered. |

## Ground rules

- **Fix every high and medium; defer every low.** Every open high or medium finding ends in exactly one outcome: **fixed**, **refuted** (by an independent arbiter), or **blocked** (it needs a product decision). Every open low ends **deferred** — registered in the debt register, `docs/plans/debt.md` (Step 4) — or **fixed**, when a fix you made for a high or medium finding also fixed it. This is the owner's rule (2026-10-16: *"Just deal with the high and medium priority code review issues. We'll defer low to later."*; AGENTS.md §5). A high is never deferred, nor a medium before the last round (Step 3, *the round cap*), nor any finding at the hard floor — an exploitable security hole, data loss or a swallowed error — which is fixed. "Too hard" and "out of scope" are not outcomes.
- **Never mute a signal.** Never skip, disable, quarantine or delete code to make anything pass (delete a file only when replacing it with a correct implementation, or when the behaviour no longer exists — and say which). In the code and tests under review and their runner's configuration, never add retries, real sleeps, longer timeouts, wider tolerances, coverage-ignore pragmas or exclusions, or a lowered threshold — not in a file, not on the command line, and not in a note telling the next session to. Two things are not test settings and are allowed: the bound your own tool puts on a shell command (Step 7), and the warm-up of a cold model with its retries (Step 1). Neither changes what a test asserts or how long a test may take.
- **Production code changes only** (a) to fix a defect a finding demonstrates, with a regression test proven able to fail (next rule) that passes after the fix, or (b) to add a minimal seam for determinism — an injectable clock, random source, or ID generator — without changing behaviour.
- **Change code only to fix it — the one exception is the break-and-restore proof.** No mutation tool and no experimental edits, not in place and not in a copy, except this one. Every new or strengthened test is proven able to fail, test by test, in one of two ways. A regression test is run against the current code before you fix it, and seen to fail. A test that already passes before any fix (a caller, entry point or boundary case the code already handles, Step 4) gets one edit: break the one property the test names, run that test alone, and see it fail naming that property. Make the break in a scratch worktree made as in Step 7, item 3, then removed; or in place, after copying the file to `scratch/` — then restore it by the exact inverse edit (never with `git checkout`, `git restore` or `git stash`, and never by copying the saved file back) and show that `cmp <file> <the scratch copy>` exits 0, so the file and its `git diff` are as they were before the break. Keep the failing output in `evidence/`; a break is never committed. Helpers you start are bound by the same rule; reviewers and arbiters are read-only and make no such edit.
- **Missing or broken static analysis / coverage tools are yours to fix**, like any other finding. "Tool not measured" is never an acceptable end state. Find a suitable standard tool, pin its version, wire it into the repo, and run it.
- **A package with no source files gets a starter scaffold** (e.g. a minimal module and a test) if the repo truly lacks any code.
- **Install nothing else.** Beyond a lint/static-analysis tool, coverage tool and test framework the package lacks, add no dependency. (A clean install from the lockfile in Step 7's scratch worktree adds none.)
- **All artifacts live under the round's update folder**:
```
runRoot/round-N/update/
  evidence/   raw outputs the update report cites (post-fix coverage, lint, etc.)
  scratch/    everything else – drafts, notes, helper agents' work, a scratch worktree – deleted after the round
```
- **Leave nothing behind.** Delete `scratch/` once the round’s report is written, removing a scratch worktree first with `git worktree remove --force <path>`. Keep only the code changes, the commit, each round’s `report.html`, `update.json` and `evidence/`.
- **Git:** commit only this round’s own changes; never push, amend, rebase, reset, revert, stash or switch branches; never use git to discard a change. (Removing the scratch worktree you made discards only its copy of the round.)
- **Follow the repository’s own documented conventions** (AGENTS.md, CONTRIBUTING, existing test helpers) — they are part of the bar.

## Procedure

### Step 1 · Preflight

1. Resolve `target`; find the repository root, HEAD commit and branch.
2. Record the run's **start dirty paths**: the tracked changes outside `.qa/`, as `git status --porcelain --untracked-files=no -- ':!.qa'` lists them. Untracked files never count: no step stages them (Step 7 stages exactly the round's paths), and a check they break runs in a clean worktree (Step 7). With `commit` on, the list must be empty: each round commits its own changes and nothing else. If it is not, stop and tell the user which paths are dirty — do not commit someone else’s work unasked.
3. Ensure the dependencies are installed (the updater never installs anything else).
4. If the agents you start run on a locally served model that may be cold, warm it first with one smoke request (for example, a one-shot run of your tool asking "reply with: ready"), under bounds of its own: the first try 300 s, its timeout tolerated; then one retry at 600 s; a second timeout is a failure to report, and the run stops there. The owner, 2026-10-23: *"Just have the workflow run a smoke test that tolerates a first timeout"*, since *"the GLM model sometimes needs to warm on the studio server, which can take 5-10 mins at times"*. Every later call keeps its normal bound (the owner, 2026-10-23: *"I don't want long timeouts for after the LLM is warmed"*). When a later call times out and the model may have gone cold again (a server unloads an idle model), re-run this warm-up, then retry that step once; a second failure is a failure to report.
5. Create the run root `<repoRoot>/.qa/code-review/<UTC timestamp>` (plain `mkdir` for the leaf, so a run is never reused), and make sure the file printed by `git rev-parse --git-path info/exclude` contains `/.qa/`.
6. Keep two lists for the whole run, both empty at the start: **settled rulings** and **owner questions**.

### Step 2 · Hand off to a fresh reviewer

Make a fresh **nonce** for round N — 32 random hex characters, for example `openssl rand -hex 16` — and keep it to yourself until this hand-off. Start a **new agent** for round N. In Claude Code, that is the `Agent` tool with a general-purpose agent; in another tool, its equivalent — a fresh session or sub-agent that does not inherit your conversation (a sub-agent of your own session is allowed; it must be started fresh for this round). Give it only this:

> Follow `<absolute path of this folder>/code-review-review.md`
> with inputs: target `<target>`; scope `<scope>`; round `N`; runDir `<runRoot>/round-N/review`; since `<commit, or none>`; nonce `<nonce>`; `openBrowser` `<yes|no>`; settledRulings `<list>`; ownerQuestions `<list>`.

`since` is `none` in round 1. In round N ≥ 2 it is the `commit` of the run's latest review that was complete — no cell `unchecked`, its `scope` the run's whole scope, its nonce passed — so the reviewer judges what has changed since, the fixes made since among it; with no such review, `since` is `none` and the review is whole. Pass nothing else: none of your findings, fixes or opinions about the code.
When it finishes, read `<runRoot>/round-N/review/findings.json` (and the HTML report if you need it). Check the file exists, parses, is for round N, and carries your nonce — so the reviewer you started for this round wrote it, never you, a helper or an earlier run; if not, say so and stop.

### Step 3 · Decide whether to stop

- Verdict **PASS** → check it first, in its `findings.json`: its `commit` is HEAD; its `dirtyPaths` hold nothing beyond the start dirty paths (Step 1) and, with `commit` no, the files this run changed; its `scope` is the run's whole scope; its `nonce` passed Step 2.
  - A PASS that fails only on `dirtyPaths`, with paths that are neither the start's nor this run's, means someone else changed tracked files during the run: stop, status **not converged**, and name those paths. A new round cannot clear them.
  - A PASS that fails any other check is not convergence: start a fresh reviewer.
  - A PASS that holds → stop. With no open finding, the status is **converged**. With open lows (a low does not fail a cell), defer each (Step 4), run Steps 7 and 8 for the round — the debt entry is its change — and stop: the status is **converged with N lows deferred (debt <id>)** — or, when the PASS also left `outsideDelta` findings, deferred with them, **converged with N lows and K out-of-delta findings deferred (debt <id>)** — reported in those words, never as a plain PASS or converged. If owner questions remain, the status is **awaiting owner**; ask the owner, and when the answers come, apply them and start another round — one past the cap, if the cap is reached, to apply them alone.
- Verdict **INCOMPLETE** with no open high or medium finding, before the last round → the reviewer could not answer some cells (missing tool, unsupported language). Do not stop: fix what made the cells unanswerable (install missing tool, add a minimal test harness), then start a new reviewer.
- **The round cap:** round N is `maxRounds` and its review is not a PASS that holds → answer it and stop, whatever the bullets above say of a FAIL, an INCOMPLETE or a PASS that fails its check (but for `dirtyPaths`). Fix every open high, and every finding at the hard floor, as Step 4 says; defer every other open medium with the open lows and `outsideDelta` findings, in the run's debt entry (Step 4, *Defer the lows*), each outcome `deferred` with that id. Run Steps 7 and 8 for the round, then stop: no fresh review follows. The status is **capped at round N with M mediums and L lows deferred (debt <id>)**, the counts computed (Step 8; L counts the `outsideDelta` findings with the lows, by severity in the entry), reported in those words, never as converged; it completes the change for AGENTS.md §5. It is **awaiting owner** instead when a high is blocked on an owner question; and **not converged** when the review left a cell `unchecked` — a gate never judged is not deferred — naming those cells and what made them unanswerable.
- Otherwise continue: fix every open high and medium finding, and defer every open low (Step 4).

**No progress is not a reason to stop** before the cap. If a fresh review raises again a finding you fixed in an earlier round, your fix did not hold: re-read the reviewer’s evidence, fix it properly, or — only with concrete evidence that the finding is wrong — put it to an arbiter. If it needs a product decision, ask the owner. Then go on to the next round.

### Step 4 · Fix every high and medium; defer every low

Work through the open findings grouped by the file they affect (high severity first). Findings that belong to no file (`row` is `""` – package checks such as missing lint tool) come first, since they can unblock everything else.

For each group:

1. Read the source file, the reviewer’s evidence, and any related docs.
2. Apply the recommended fix (or a better one) **in the repository**, to the class of defect, not only the line cited, every new test proven able to fail (ground rules):
   - every caller, writer and entry point of the value or invariant, and the plural, concurrent and boundary cases beside the single one — two at once, the largest, the empty — each with a regression test;
   - a check of an outside format (a parser, validator or filter) follows the format's own implementation, cited with its version and the date read; it takes its tests from that implementation's grammar (escapes, quoting, continuations) and runs over every such input the repository ships. It refuses what the finding shows it misreads, and no more: a refusal a user would see beyond that, or one a plan or doc says otherwise of, is an owner question (Step 6);
   - a change to what creates a file, folder, process, lock or container is tested on success, on each failure, and for nothing left behind, compared whole;
   - a name or field that says something happened (`logged`, `saved`, `removed`) is backed by that action on the same path;
   - errors are told apart by type or code, never by message text.
3. Run the relevant command(s) to verify the fix resolves the finding (e.g. re-run the linter, re-run coverage, re-run the failing test).
4. If the fix is non-trivial, you may start a helper sub-agent with the same rules and the finding's whole record; review its diff before integrating.

**Defer the lows** — with the `outsideDelta` findings, and, at the round cap, the mediums (Step 3). Every open low not already fixed goes into the debt register, `docs/plans/debt.md`, in this round's change (its commit, with `commit` on). A low is already fixed only as the code at HEAD shows: read each in the code, since a fix need not name the finding it closes, and search every commit's whole message (`git log --format=%B`), not only its subject. Keep one entry for the run, opened by the first round that defers and extended by each later one: the next free id; a row per deferred finding (its id, file and title), under the path of the round's `findings.json`; why it was accepted (the owner's rule above); its cost while it stays; its payoff; and the date. At the round cap, the entry also lists that round's fixes as fixed at the cap and not re-reviewed. Run `npm run docs`: it writes the register's and the index's counts and open-debt lists (rules/docs.md); never edit them by hand. Each deferred low's outcome is `deferred`, with the entry's id.

**Parallel helpers** are allowed only when:

1. The repository permits concurrent writes (no "one writer at a time" rule in AGENTS.md or CONTRIBUTING).
2. Each helper works on a disjoint set of files; shared files (e.g. configuration, shared test helpers) must be edited by you sequentially.

### Step 5 · Dispute a finding (optional)

If you have concrete evidence that a finding is factually wrong, start a **fresh arbiter agent** with the finding and your counter-evidence. Instruct it to read the code and decide whether the finding **stands** or is **refuted**. If refuted, add the finding’s id to **settled rulings** with status `refuted`.

### Step 6 · Blocked findings

If a finding cannot be fixed without a product decision (e.g. "Should this API be public?"), write a clear question and add it to **owner questions** in the form:

```
<finding id> (<location>): <question>
```

Also record the question in the repository’s decision queue if one exists.

### Step 7 · Integrate

1. Read `git status` and `git diff` for this round and check every change against the ground rules. Fix any violation.
2. Run the full test suite twice — the second time with randomised order if the runner supports it — then coverage once, and any static-analysis or security scans required by the repo. Run `gateCommand` if provided. Fix whatever fails, at its root cause, and re-run until everything passes. A tool that runs commands may end one at its own default bound (opencode's shell, for example, stops a foreground command after two minutes: v2.0.32, its default read from the binary 2026-10-23): give each long command — the full suite, coverage — a bound above its run time, and treat a command cut short as no result, never as a reason to run less.
3. A check that fails only because of files outside the round — untracked files, another agent's unfinished work in a shared checkout — is run in a clean worktree of HEAD with the round's changes applied, never with the check excluded or its command narrowed; the command you record is the one you ran, in full. With `s` the absolute path of the round's `scratch/` folder, from the repository root:

```sh
git add -- <the round's paths>                    # the round's changes, new files included
git diff --cached --binary > "$s/round.patch"
git worktree add --detach "$s/clean" HEAD
git -C "$s/clean" apply --index "$s/round.patch"
(cd "$s/clean" && npm ci && <the check, in full>)  # npm ci: the clean install from the lockfile
git worktree remove --force "$s/clean"
```

4. With `commit` on and everything green: first write the round's outcomes — the `outcomes` array of Step 8, each deferred low with its debt id — to `scratch/outcomes.json`, and compute every count the message states with a command over it and `findings.json` (for example `jq '[.[] | select(.outcome == "fixed")] | length' scratch/outcomes.json`). Then stage exactly this round’s changes (`git add -- <paths>`; never anything under `/.qa/`) and commit:

```
code-review-update round N – <fixed> of <total> review findings fixed, <deferred> lows deferred (<debt id>)

Target: <target> (scope: <scope>)
Review: <runRoot>/round-N/review/report.html (verdict <verdict>, at <commit>)

- <id> [<severity>] <outcome>: <title>
- …
```

with the deferral clause only when a low was deferred — at the round cap, `<m> mediums and <l> lows deferred (<debt id>)` — plus any required trailer.

If anything is still red, do not commit; explain why in the update report and the next review will see it.

### Step 8 · Write and open the update report

Write `<runRoot>/round-N/update/update.json` — the round’s record; its `outcomes` are Step 7's `scratch/outcomes.json`. Compute every count in it, in the report and in the commit message with a command over `findings.json` and those outcomes, recorded in `integration.commands`; never count by hand. Every test, file, commit and debt id the round names exists under that name at its commit:

```json
{
  "workflow": "code-review-update",
  "round": 1,
  "target": "",
  "scope": [],
  "review": {"path": "<runRoot>/round-1/review/report.html", "verdict": "fail", "commit": "", "nonce": "", "open": {"high":0,"medium":0,"low":0}},
  "outcomes": [{"id":"R1-STATIC-001","severity":"medium","gate":"STATIC","row":"","location":"","title":"","outcome":"fixed","debt":null,"summary":"","files":[],"ruling":null,"question":"","options":[]}],
  "integration": {"green":true,"commands":[{"command":"","purpose":"","exitCode":0}],"coverageBefore":[],"coverageAfter":[],"violationsFixed":[],"committed":true,"commit":"full sha","note":""},
  "newRulings": [],
  "ownerQuestions": [],
  "filesChanged": [],
  "history": [{"round":1,"open":{"high":0,"medium":0,"low":0}}],
  "timestamp":""
}
```

An outcome is `fixed`, `refuted`, `blocked` or `deferred`; `debt` is the debt entry's id (`"D81"`) for a deferred finding, else `null`.

Then build `<runRoot>/round-N/update/report.html` exactly like the review report (copy `report-head.html`, replace `REPORT_TITLE` with `Code-review update R<N> – <STATE>`, append the body sections listed in step 6 of [`../unit-tests/unit-tests-update.md`](../unit-tests/unit-tests-update.md), adjusted for code-review specifics — its states, `LOWS DEFERRED` and `CAPPED` included, and its colours for every outcome, `deferred` included). Open it with the same command as the review workflow.

### Step 9 · Finish

Only when the loop has stopped — a fresh review passed every gate, or round `maxRounds` was answered — tell the user in a few lines:

- The final status (converged; converged with N lows deferred (debt <id>), with the out-of-delta clause when there were any; capped at round N with M mediums and L lows deferred (debt <id>); awaiting owner; not converged).
- How many rounds were run.
- The commits made.
- The final review’s verdict and any open findings.
- Owner questions, if any.
- Paths of the final review report and the run root.

---

The two workflows together implement an **adversarial code-review loop**: a fresh reviewer finds problems, the updater fixes them, and the cycle repeats until the code meets all quality gates or the round cap is reached.

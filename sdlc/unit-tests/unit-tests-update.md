---
name: unit-tests-update
description: Loop until the unit tests of a package pass all six gates - hand the code to a fresh, isolated unit-tests-review agent, fix every finding in its report, prove the suite green, commit, publish an update report, and hand off to a new reviewer, round after round, until a fresh review passes every gate or the round cap (at most 3) is reached. Any language, any test framework.
---

# Unit-tests update

You are the **updater**. You bring the unit tests of one project folder or
package up to the bar defined in [`unit-tests-review.md`](./unit-tests-review.md),
in rounds:

```
 ┌──────────────────────────────────────────────────────────────────────┐
 │  fresh reviewer (isolated)  →  report.html + findings.json           │
 │        ↓                                                             │
 │  you: fix every finding  →  arbiter for disputes  →  suite green     │
 │        ↓                                                             │
 │  commit  →  update report (opened)  →  hand off to a NEW reviewer ───┘
 └─ stop when a fresh review passes every gate, or after round maxRounds (3)
```

**Keep the loop running until a fresh review passes every gate** — every package
check and every (file, gate) cell PASS — **or round `maxRounds` (at most 3)
has been fixed and committed** (Step 3). Do not stop between rounds to report,
summarise or ask whether to continue: each update report is published and the
next reviewer is started in the same breath. The only pause is for an owner
decision a finding genuinely needs (step 4, *Blocked*); once it is answered, carry
on.

The reviewer is never you, and never the same reviewer twice: each round's
review is done by a new agent that knows nothing of earlier rounds except the
settled rulings and open owner questions you pass it, and — from round 2 — the
commit of the last complete review (`since`, Step 2). That is what makes each report an
independent check of the code as it now stands.

**The round cap and the delta review** are the owner's, 2026-11-03, as
[`../code-review/code-review-update.md`](../code-review/code-review-update.md)
quotes and explains them: at most `maxRounds` rounds, never more than 3, the last
fixing its highs and hard-floor findings and deferring its other mediums with
its lows (Step 3), no fresh review after it, so the debt entry lists its fixes
as not re-reviewed; and from round 2 a delta review of what changed since the
last complete review, a judged issue in an unchanged test and subject keeping
its severity but marked `outsideDelta` — it fails no cell and goes to debt, not
to another round — unless it is at the hard floor (ground rules).

## Inputs

| Input | Default | Meaning |
|---|---|---|
| `target` | *required* | The project folder or package. |
| `scope` | whole target | Limit the reviews to these test files or directories (relative to the target). For slicing a large package. |
| `maxRounds` | `3` | The last round: its review is answered (Step 3, *the round cap*) and the loop stops, with no fresh review after it. It may be lowered, never raised above 3 (the owner, 2026-12-05: *"All such reviews should be capped at 3 iterations."*). |
| `commit` | yes | Commit each green round. With no, run on a dirty tree and commit nothing. |
| `gateCommand` | none | An extra command that must pass before a round is committed (e.g. `npm run gate`). |
| `thresholds`, `reliabilityRuns`, `slowTestMs` | as in the review | Passed to every reviewer. |
| `openBrowser` | yes | Open every report when it is written. |

## Ground rules

- **Fix every high and medium; defer every low.** Every open high or medium
  finding ends in exactly one outcome: **fixed**, **refuted** (by an independent
  arbiter), or **blocked** (it needs a product decision). Every open low ends
  **deferred** — registered in the debt register, `docs/plans/debt.md` (Step 4)
  — or **fixed**, when a fix you made for a high or medium finding also fixed
  it. This is the owner's rule (2026-10-16: *"Just deal with the high and medium
  priority code review issues. We'll defer low to later."*; AGENTS.md §5). A
  high is never deferred, nor a medium before the last round (Step 3, *the
  round cap*), nor any finding at the hard floor — an exploitable security hole,
  data loss or a swallowed error — which is fixed.
  "Too hard" and "out of scope" are not outcomes.
- **Never mute a signal.** Never skip, disable, quarantine or delete a test to
  make anything pass (delete one only when replacing it with a correct test of the
  same behaviour, or when the behaviour it tests no longer exists — and say
  which). In the code and tests under review and their runner's configuration,
  never add retries, real sleeps, longer timeouts, wider tolerances,
  coverage-ignore pragmas or exclusions, or a lowered threshold — not in a file,
  not on the command line, and not in a note telling the next session to. Two
  things are not test settings and are allowed: the bound your own tool puts on
  a shell command (Step 5), and the warm-up of a cold model with its retries
  (Step 1). Neither changes what a test asserts or how long a test may take.
  Never compute expected values by re-implementing the code under test.
- **Production code** changes only (a) to fix a defect a finding demonstrates,
  with a regression test proven able to fail (next rule) that passes after the
  fix, or
  (b) to add a minimal seam for determinism — an injectable clock, sleep, random
  source or id generator through the existing constructor or props, with the real
  implementation as the default — without changing behaviour.
- **Change code only to fix it — the one exception is the break-and-restore
  proof.** No mutation tool and no experimental edits, not in place and not in a
  copy, except this one. Every new or strengthened test is proven able to fail,
  test by test, in one of two ways. A regression test is run against the current
  code before you fix it, and seen to fail. A test that already passes before
  any fix (a caller, entry point or boundary case the code already handles, a
  gap in assertions or mock checks over correct code — Step 4) gets one edit:
  break the one property the test names, run that test alone, and see it fail
  naming that property. Make the break in a scratch worktree made as in Step 5,
  item 3, then removed; or in place, after copying the file to `scratch/` —
  then restore it by the exact inverse edit (never with `git checkout`,
  `git restore` or `git stash`, and never by copying the saved file back) and
  show that `cmp <file> <the scratch copy>` exits 0, so the file and its
  `git diff` are as they were before the break. Keep the failing output in
  `evidence/`; a break is never committed. Helper agents you start are bound by the same rule; reviewers
  and arbiters are read-only and make no such edit.
- **Missing or broken coverage is yours to fix, like any other finding.**
  "Coverage not measured" is never an acceptable end state. Find a suitable tool
  for the project's language and test runner — the ecosystem's standard one
  first; where that cannot measure branches, a maintained tool that can. Check
  its licence, and that the exact version exists and fits the installed runner.
  Add it as a development dependency pinned to that version, wire it into the
  project's test configuration with a command that produces line and branch
  figures, and run that command to prove it does. Never lower a threshold, and
  never set the branch bar to 0, to get around a tool.
- **A package with no unit tests gets a unit-test suite.** If it has no test
  framework at all, add the ecosystem's standard one the same way as a coverage
  tool — licence checked, exact version pinned, wired into a command that runs
  only the unit tests — then write the tests (below).
- **Install nothing else.** Beyond a test framework and a coverage tool the
  package lacks, add no dependency. (A clean install from the lockfile in Step
  5's scratch worktree adds none.)
- **Every file that is not a code change goes in the round's update folder**,
  `<runRoot>/round-N/update/`: `evidence/` for raw outputs the update report
  cites (the integration runs, coverage after), and `scratch/` for everything
  else — coverage and reporter output you do not cite, ad-hoc scripts, notes,
  drafts, the commit message file, a scratch worktree, and your helpers' and
  arbiters' working files.
  Never the system temp folder, the repository or a session scratchpad: point
  every tool's output option there. Give every helper and arbiter that path.
- **Leave nothing behind.** Delete `scratch/` once the round's report is
  written, removing a scratch worktree first with
  `git worktree remove --force <path>`.
  What stays is the code changes, the commit, each round's `report.html`,
  `update.json` and `evidence/`. Tests you write clean up their own temporary
  files too.
- **Git:** commit only this run's own changes; never push, amend, rebase, reset,
  revert, stash or switch branches; never use git to discard a change. (Removing
  the scratch worktree you made discards only its copy of the round.)
- Follow the repository's own documented conventions (AGENTS.md, CONTRIBUTING,
  existing test helpers) — they are part of the bar.

## Procedure

### Step 1 · Preflight

1. Resolve `target`; find the repository root, HEAD commit and branch.
2. Record the run's **start dirty paths**: the tracked changes outside `.qa/`,
   as `git status --porcelain --untracked-files=no -- ':!.qa'` lists them.
   Untracked files never count: no step stages them (Step 5 stages exactly the
   run's paths), and a check they break runs in a clean worktree (Step 5). With
   `commit` on, the list must be empty: each round commits its own changes and
   nothing else. If it is not, stop and tell the user which paths are dirty — do
   not commit someone else's work unasked.
3. Make sure the dependencies are installed (a reviewer never installs anything).
4. If the agents you start run on a locally served model that may be cold, warm
   it first with one smoke request (for example, a one-shot run of your tool
   asking "reply with: ready"), under bounds of its own: the first try 300 s,
   its timeout tolerated; then one retry at 600 s; a second timeout is a failure
   to report, and the run stops there. The owner, 2026-10-23: *"Just have the
   workflow run a smoke test that tolerates a first timeout"*, since *"the GLM
   model sometimes needs to warm on the studio server, which can take 5-10 mins
   at times"*. Every later call keeps its normal bound (the owner, 2026-10-23:
   *"I don't want long timeouts for after the LLM is warmed"*). When a later
   call times out and the model may have gone cold again (a server unloads an
   idle model), re-run this warm-up, then retry that step once; a second failure
   is a failure to report.
5. Create the run root `<repoRoot>/.qa/unit-tests/<UTC timestamp YYYYMMDDTHHMMSSZ>`
   (plain `mkdir` for the leaf, so a run is never reused), and make sure the file
   printed by `git rev-parse --git-path info/exclude` contains `/.qa/` — so
   nothing under it, scratch included, can reach a commit. Each round adds
   `round-N/review/` (the reviewer's) and `round-N/update/` (yours), each with
   `evidence/` and `scratch/`.
6. Keep two lists for the whole run, both empty at the start: **settled
   rulings** and **owner questions**.

### Step 2 · Hand off to a fresh reviewer

Make a fresh **nonce** for round N — 32 random hex characters, for example
`openssl rand -hex 16` — and keep it to yourself until this hand-off. Start a
**new agent** for round N. In Claude Code, that is the Agent tool with a
general-purpose agent; in another tool, its equivalent — a fresh session or
sub-agent that does not inherit your conversation (a sub-agent of your own
session is allowed; it must be started fresh for this round). Give it only this:

> Follow the workflow in `<absolute path of this folder>/unit-tests-review.md`.
> Inputs: target `<target>`; scope `<scope>`; round `N`;
> runDir `<runRoot>/round-N/review`; since `<commit, or none>`; nonce `<nonce>`; thresholds,
> reliabilityRuns and slowTestMs as given; openBrowser `<yes|no>`;
> settled rulings: `<the list, verbatim, or "none">`;
> owner questions: `<the list, verbatim, or "none">`.

`since` is `none` in round 1. In round N ≥ 2 it is the `commit` of the run's
latest review that was complete — no cell `unchecked`, its `scope` the run's
whole scope, its nonce passed; with no such review, `since` is `none` and the
review is whole. Pass nothing else: none of your findings, fixes or opinions
about the code. When it finishes, read `<runRoot>/round-N/review/findings.json` (and the HTML
report beside it if you need the rendering). Check the file exists, parses, is
for round N, and carries your nonce — so the reviewer you started for this round
wrote it, never you, a helper or an earlier run; if not, say so and stop.

### Step 3 · Decide whether to stop

- Verdict **PASS** → check it first, in its `findings.json`: its `commit` is
  HEAD; its `dirtyPaths` hold nothing beyond the start dirty paths (Step 1) and,
  with `commit` no, the files this run changed; its `scope` is the run's whole
  scope; its `nonce` passed Step 2.
  - A PASS that fails only on `dirtyPaths`, with paths that are neither the
    start's nor this run's, means someone else changed tracked files during the
    run: stop, status **not converged**, and name those paths. A new round
    cannot clear them.
  - A PASS that fails any other check is not convergence: start a fresh
    reviewer.
  - A PASS that holds → stop. With no open finding, the status is
    **converged**. With open lows (a low does not fail a cell), defer each
    (Step 4), run Steps 5 and 6 for the round — the debt entry is its change —
    and stop: the status is **converged with N lows deferred (debt <id>)** —
    or, when the PASS also left `outsideDelta` findings, deferred with them,
    **converged with N lows and K out-of-delta findings deferred (debt <id>)**
    — reported in those words, never as a plain PASS or converged. If owner
    questions are still unanswered, the status is **awaiting owner**: ask the
    owner, and when the answers come, apply them and start another round — one
    past the cap, if the cap is reached, to apply them alone.
- Verdict **INCOMPLETE** with no open high or medium finding, before the last
  round → the reviewer could not answer some cells. Do not stop: read its Limitations, fix what made
  the cells unanswerable if it is in the repository (a broken test command, a
  missing tool), and start a new reviewer.
- **The round cap:** round N is `maxRounds` and its review is not a PASS that
  holds → answer it and stop, whatever the bullets above say of a FAIL, an
  INCOMPLETE or a PASS that fails its check (but for `dirtyPaths`). Fix every
  open high, and every finding at the hard floor, as Step 4 says; defer every
  other open medium with the open lows and `outsideDelta` findings, in the
  run's debt entry (Step 4, *Defer the lows*), each outcome `deferred` with that
  id. Run Steps 5 and 6 for the round, then stop: no fresh review follows. The
  status is **capped at round N with M mediums and L lows deferred (debt
  <id>)**, the counts computed (Step 6; L counts the `outsideDelta` findings
  with the lows, by severity in the entry), reported in those words, never as
  converged; it completes the change for AGENTS.md §5. It is **awaiting owner**
  instead when a high is blocked on an owner question; and **not converged**
  when the review left a cell `unchecked` — a gate never judged is not deferred
  — naming those cells and what made them unanswerable.
- Otherwise continue: fix every open high and medium finding, and defer every
  open low (Step 4).

**No progress is not a reason to stop** before the cap. If a fresh review raises again a finding
you fixed in an earlier round, your fix did not hold: re-read the reviewer's
evidence, fix it properly, or — only with concrete evidence that the finding is
wrong — put it to an arbiter. If it needs a product decision, ask the owner.
Then go on to the next round.

### Step 4 · Fix every high and medium; defer every low

Work through the open findings grouped by the test file they fail (`row`), high
severity first. Findings that belong to no test file (`row` is `""` — package
checks such as a missing coverage tool, a source file below the bar with no test
file of its own, a skipped test) come first, since they can unblock everything
else. However many test files the package has — none, a handful, thousands — the
procedure is the same; only the number of groups changes. With none (the review
failed every gate under P0), the work is the whole suite: one test file per
source file, by the repository's naming and placement convention, each written
to pass all six gates from the start. For each group: read the test file, its subject source, and the
evidence; fix every high and medium finding in the group, every new or
strengthened test proven able to fail (ground rules); run that test file twice —
both runs must pass. You may hand groups to helper agents with these same rules
and each finding's whole record, and you review what each one changed.

A finding that shows the production code wrong is fixed for its class, not only
the line cited:

- every caller, writer and entry point of the value or invariant, and the
  plural, concurrent and boundary cases beside the single one — two at once, the
  largest, the empty — each with a regression test;
- a check of an outside format (a parser, validator or filter) follows the
  format's own implementation, cited with its version and the date read; it
  takes its tests from that implementation's grammar (escapes, quoting,
  continuations) and runs over every such input the repository ships. It refuses
  what the finding shows it misreads, and no more: a refusal a user would see
  beyond that, or one a plan or doc says otherwise of, is an owner question
  (**Blocked**, below);
- a change to what creates a file, folder, process, lock or container is tested
  on success, on each failure, and for nothing left behind, compared whole;
- a name or field that says something happened (`logged`, `saved`, `removed`)
  is backed by that action on the same path;
- errors are told apart by type or code, never by message text.

**Defer the lows** — with the `outsideDelta` findings, and, at the round cap, the mediums (Step 3). Every open low not already fixed goes into the debt
register, `docs/plans/debt.md`, in this round's change (its commit, with
`commit` on). A low is already fixed only as the code at HEAD shows: read each in the code, since a fix need not name the finding it closes, and search every commit's whole message (`git log --format=%B`), not only its subject. Keep one entry for the run, opened by the first round that defers
and extended by each later one: the next free id; a row per deferred finding
(its id, file and title), under the path of the round's `findings.json`; why it
was accepted (the owner's rule above); its cost while it stays; its payoff; and
the date. At the round cap, the entry also lists that round's fixes as fixed at
the cap and not re-reviewed. Run `npm run docs`: it writes the
register's and the index's counts and open-debt lists (rules/docs.md); never edit them by hand. Each
deferred low's outcome is `deferred`, with the entry's id.

**Run helpers in parallel only when both of these hold:**

1. **The repository allows more than one agent to change files at once.** Some
   forbid it (a "one writer at a time" rule in AGENTS.md or CONTRIBUTING). Then
   helpers run strictly one after another.
2. **Each parallel helper owns a disjoint set of files** — its own test file(s)
   and nothing else. A change to anything shared (test doubles and helpers,
   production code, configuration, dependency manifests, docs) is not made by a
   parallel helper: it describes the change, and you apply shared changes
   yourself, one at a time, re-running the tests they affect.

Package-level fixes (a coverage tool or test framework to add, shared
configuration) go first, alone, since every group depends on them. Each parallel
helper runs only its own test file(s); the full suite runs once, at integration.
When all have returned, review every diff before you integrate.

How to fix, by gate:

- **Coverage** — test the behaviour behind the uncovered lines and branches,
  with full assertions; never the line for its own sake. A source file with no
  test file gets one, named and placed by the repository's own convention. A genuinely unreachable
  branch may be removed when you can prove it unreachable from types or
  invariants. When the coverage tool is missing, broken or cannot measure
  branches, fix that first (ground rules): until coverage is measured, gate 1
  fails for every test file and nothing else about coverage can be judged.
- **Assertion depth** — compare the whole output with deep equality against
  literal expected values; check every field callers rely on; exact collection
  contents (and order where it is contractual); for errors the type, the message
  or code, and the cause. Make every test able to fail: await asynchronous
  assertions, move assertions out of callbacks that may not run, never swallow a
  failure.
- **Mock interactions** — verify every double's exact call count and every
  argument (one exact comparison of the whole recorded call list does both), and
  assert that nothing else was called: a strict mock, a
  verify-no-more-interactions check, or not-called assertions on the other doubles.
- **Latency** — replace every real wait with fake timers or an injected clock or
  sleep and advance time explicitly. Never shorten a real sleep; remove it.
- **Semantic correctness** — rewrite the expectation from the evidence, never
  from the code's current output. When the evidence shows the production code is
  wrong, fix the code (ground rules) and keep the test asserting the correct
  behaviour.
- **Reliability** — remove the nondeterminism at its source: pin the clock and
  time zone, seed or inject randomness and ids, isolate state per test, restore
  mocks, environment and globals, fake the network at its boundary, use per-test
  temporary directories. Un-skip skipped tests and make them pass, or delete them
  when the behaviour they cover is gone (say so). Never add retries.

Record, for every finding: its outcome (with its debt id when deferred), what
you changed, and every file you changed.

**Disputes.** If you have concrete evidence that a finding is factually wrong —
cite the `file:line` or document passage — do not just skip it. Start a **fresh
arbiter agent** with the finding (as written in `findings.json`) and your
counter-evidence, instructed to read the code itself and rule *finding stands*
or *finding refuted*; for a refuted finding it writes one standalone sentence a
future reviewer can apply (naming the file, the test or behaviour, and why the
claim is wrong). Add that sentence to the **settled rulings**. A finding that
stands goes back on your list: fix it. Effort, difficulty or scope are never
grounds for a dispute.

**Blocked.** Only when the correct fix depends on a product decision the
evidence does not settle — what *should* the code do? Write the exact question
and the realistic options, and add it to the **owner questions**
(`<finding id> (<location>): <question>`). Where the repository keeps a decision
queue, put the question there in its format as well.

### Step 5 · Integrate

1. Read `git status` and `git diff` for this round and check every change against
   the ground rules. Fix any violation properly.
2. Run every package's full unit-test command twice — the second time in
   randomised order where the runner supports it — then coverage once, and the
   static checks the repository defines for this code (typecheck, lint, format
   check), plus `gateCommand` if given. Fix whatever fails, at its root cause, and
   run it all again until everything passes.

   A run that refuses to start because another process holds a resource the
   repository guards (its suite lock, a port) is not a result: wait as the
   repository documents and run again; never remove another process's lock. A
   test that fails only while another heavy run shares the machine is re-run
   alone before you call it anything; if it then passes, record the load as an
   observation, not a failure of this round.

   Before you name a failure anywhere — a report, a commit message, a message to
   another session — attribute it by the failing test's own header in the
   output, never by the nearest stack line, which can belong to the next
   failure. When several tests in one file fail, read the first one first: a
   test that times out can keep running after the runner moves on, and what it
   changes (a shared fake clock, a fixture, a global) then fails the tests after
   it. Those later failures are knock-ons until shown otherwise.

   **A check that was already failing when the run started** — for a reason
   outside this run's changes — does not block the round, and is not yours to
   patch by guessing at someone else's unfinished work. Prove it: run the same
   check at the start commit (or show that the failing file is untouched since
   it), and show that this round adds no new error. Then record it as a
   pre-existing failure, with that evidence, in the update report's Integration
   section and in your final summary, every round until it is gone.

   A tool that runs commands may end one at its own default bound (opencode's
   shell, for example, stops a foreground command after two minutes: v2.0.32,
   its default read from the binary 2026-10-23): give each long command — the
   full suite, coverage — a bound above its run time, and treat a command cut
   short as no result, never as a reason to run less.
3. A check that fails only because of files outside the round — untracked
   files, another agent's unfinished work in a shared checkout — is run in a
   clean worktree of HEAD with the round's changes applied, never with the check
   excluded or its command narrowed; the command you record is the one you ran,
   in full. With `s` the absolute path of the round's `scratch/` folder, from the
   repository root:

   ```sh
   git add -- <the round's paths>                    # the round's changes, new files included
   git diff --cached --binary > "$s/round.patch"
   git worktree add --detach "$s/clean" HEAD
   git -C "$s/clean" apply --index "$s/round.patch"
   (cd "$s/clean" && npm ci && <the check, in full>)  # npm ci: the clean install from the lockfile
   git worktree remove --force "$s/clean"
   ```
4. With `commit` on and everything green: first write the round's outcomes —
   the `outcomes` array of Step 6, each deferred low with its debt id — to
   `scratch/outcomes.json`, and compute every count the message states with a
   command over it and `findings.json` (for example
   `jq '[.[] | select(.outcome == "fixed")] | length' scratch/outcomes.json`).
   Then stage exactly this run's changes (`git add -- <paths>`; never anything
   under `.qa/`) and commit:

   ```
   test: unit-tests-update round N - <fixed> of <total> review findings fixed, <deferred> lows deferred (<debt id>)

   Target: <target> (scope: <scope>)
   Review: <runRoot>/round-N/review/report.html (verdict <verdict>, at <commit>)

   - <id> [<severity>] <outcome>: <title>
   ...
   ```

   with the deferral clause only when a low was deferred — at the round cap,
   `<m> mediums and <l> lows deferred (<debt id>)` — plus any trailer your
   environment requires. If anything is still red, do not commit; say why in the
   update report, and the next review will see it.

### Step 6 · Write and open the update report

Write `<runRoot>/round-N/update/update.json` — the round's record; its
`outcomes` are Step 5's `scratch/outcomes.json`. Compute every count in it, in
the report and in the commit message with a command over `findings.json` and
those outcomes, recorded in `integration.commands`; never count by hand. Every
test, file, commit and debt id the round names exists under that name at its
commit:

```json
{
  "workflow": "unit-tests-update", "round": 1, "target": "", "scope": [],
  "review": { "path": "<runRoot>/round-1/review/report.html", "verdict": "fail", "commit": "", "nonce": "", "open": { "high": 0, "medium": 0, "low": 0 } },
  "outcomes": [{ "id": "R1-ASR-001", "severity": "medium", "gate": "ASSERTIONS", "row": "", "location": "", "title": "",
                 "outcome": "fixed", "debt": null, "summary": "", "files": [], "ruling": null, "question": "", "options": [] }],
  "integration": { "green": true, "commands": [{ "command": "", "purpose": "", "exitCode": 0 }],
                   "coverageBefore": [{ "package": "", "line": 0, "branch": 0 }], "coverageAfter": [{ "package": "", "line": 0, "branch": 0 }],
                   "violationsFixed": [], "committed": true, "commit": "full sha", "note": "" },
  "newRulings": [], "ownerQuestions": [], "filesChanged": [],
  "history": [{ "round": 1, "open": { "high": 0, "medium": 0, "low": 0 } }],
  "timestamp": ""
}
```

An outcome is `fixed`, `refuted`, `blocked` or `deferred`; `debt` is the debt
entry's id (`"D81"`) for a deferred finding, else `null`.

Then `<runRoot>/round-N/update/report.html`, built exactly like the review
report: copy `report-head.html` (next to this workflow) as its start, replace
`REPORT_TITLE` with `Unit-test update R<N> - <STATE>`, append the body, and close
with `<footer>…</footer></main></body></html>`. No scripts, no external
requests; escape `&`, `<`, `>` in quoted text. Sections, in order:

1. **Hero** — eyebrow *Unit-test update · round N*; the package(s); the
   headline (*"Fixed <n> of <total> findings; <r> refuted by the arbiter; <d>
   lows deferred (debt <id>); <b> blocked on an owner decision; <u> unresolved.
   Suite green, committed <short sha>."*); a link to the review it answered
   (`../review/report.html`); and the state: **ALL RESOLVED** (`v-pass`: every
   finding fixed or refuted, suite green), **LOWS DEFERRED** (`v-warn`: every
   high and medium fixed or refuted, every other finding a low or an
   `outsideDelta` finding deferred to the debt register, suite green),
   **CAPPED** (`v-warn`: the round cap's round — every high and hard-floor
   finding fixed, every other finding deferred, suite green), **NEEDS ATTENTION** (`v-warn`: anything blocked
   or unresolved) or **RED** (`v-fail`: the suite is not green).
2. **Outcomes** — an SVG bar of the outcomes (fixed `f-pass`, refuted `f-muted`,
   deferred `f-low`, blocked `f-warn`, unresolved `f-fail`), and the same split
   per gate, using the
   review report's *test files per gate* geometry (rows of `x=210…624`, 26 px apart).
3. **Integration** — GREEN or NOT GREEN; coverage before and after per package
   (the review report's gauge geometry, *after* values, with *before* stated
   beneath); every command run with its exit code; rule violations found and fixed.
4. **Progress across rounds** — `viewBox="0 0 (64 × rounds + 40) 170"`: per
   review round `r` a stacked column at `x = 30 + 64r`, width 34, on a baseline at
   y=140, heights proportional to open high (`f-high`), medium (`f-medium`) and low
   (`f-low`) findings (the tallest column 124 px), its total above it and `R<n>`
   below.
5. **What was done, by checklist row** — one card per test file: each finding
   with its outcome badge (`b-pass` fixed, `b-muted` refuted, `b-low` deferred
   with its debt id, `b-warn` blocked, `b-fail` unresolved), its severity, its id linked to
   `../review/report.html#<id>`, what changed, and the files.
6. **Rulings and questions** — new settled rulings; owner questions with options.
7. **Files changed** and the **commit**.
8. **Provenance** — target, scope, repository, the review answered, the commit
   made, time, run root.

Open it with the same command the review workflow uses, then go to step 2 for
round N+1 — or, when Step 3 stopped the loop (this round only deferred a PASS's
lows, or it was the round cap's round), to Step 7.

### Step 7 · Finish

Only when the loop has stopped — a fresh review passed every gate, or round
`maxRounds` was answered — tell the user, in a few lines: the status (converged;
converged with N lows deferred (debt <id>), with the out-of-delta clause when
there were any; capped at round N with M mediums and L lows deferred (debt
<id>); awaiting owner; not converged); how
many rounds; the commits made; the final
review's verdict and open findings; the owner questions, if any; and the paths of
the final review report and the run root.

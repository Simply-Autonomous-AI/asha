---
title: asha Workflows
description: How changes to asha are planned, coded, tested, documented and adversarially reviewed, how debt is tracked, and the checklists that define done.
---

# Workflows

How a change moves from idea to commit. Human review is optional (PRINCIPLES §21), so the checklists at the end define "done". The dated notes behind each rule, when it was added and what escaped to earn it, are on [Workflow history](workflows-history.md).

<div class="facts"><span>verified 2026-09-27</span><span>gate: <code>npm run check</code></span><span>rules: <a href="../../AGENTS.md">AGENTS.md</a></span><span>sources: PRINCIPLES.md §17–§21, package.json</span></div>

> [!SUMMARY]
> - Every change: test first, docs true in the same commit, one adversarial review, `npm run check` green, commit on `main` with a `Review:` trailer.
> - Future work is built only from a *ready* plan.
> - Review findings are fixed, rebutted with evidence, or declined as nits — never declined for correctness, security, data loss or a principle.
> - Owner questions go through `npm run decisions`, not chat; shortcuts go in the debt register.

## The whole flow {#flow}

![A fix made in response to the review does not start a second review, unless the fix is itself a new design (PRINCIPLES §18). Work that implements a plan starts from a ready plan ([below](#planning)).](workflow.svg)

## Planning workflow {#planning}

Future work lives only in docs/plans/ (`docs/plans/index.md`) (PRINCIPLES §19), and nothing is implemented from a plan that is not *ready* — with one exception (the owner, 2026-09-29, record `pattern-build-before-ready`, PRINCIPLES §19): a pattern-demo plan whose only step left before ready is its premise probes on the model may have its model-free parts built, on a branch, never merged before the plan is ready.

![Draft, plan review, ready, in progress, completion review, done. A gap found by the completion review goes back to be fixed.](plan-lifecycle.svg)

1. **Write the plan** as `docs/plans/<slug>.md` from the plan template (`docs/plans/template.md`), listed in the plans index (`docs/plans/index.md`) as *draft*: numbered requirements (`R1`… with MUST / MUST NOT), open questions each a <code>TODO&#58;</code> naming who decides, and acceptance criteria (`A1`…), each an observable check naming its requirements.
2. **Plan review** ([adversarial](#review), one round): are the requirements unambiguous, complete and testable, each proven by a criterion?
3. **Close the open questions:** the owner answers only owner decisions (cost, product behaviour, anything user-visible, legal — PRINCIPLES §4), dated; the planning agent decides the rest, with its reason.
4. **Ready** when the [plan-ready checklist](#check-plan) passes; set it in the plan and the index.
5. **Implement** (*in progress*) through the [coding](#coding), [testing](#testing) and [documentation](#documentation) workflows.
6. **Completion review** with the [completion-review prompt](#completion-prompt): evidence in every cell of the requirement table, or it is a material gap.
7. **Done** in the completing commit: criteria checked off with evidence, the completion table on the plan page, durable docs as built (badges removed), retired debt paid in the debt register (`docs/plans/debt.md`; `npm run docs` then writes the register's and the index's counts and open-debt lists, never edited by hand), the plan checked off in the index and moved, with its render and any diagram only it uses, to `docs/plans/archive/`, its row to the index's archived table and every link to it rewritten.

## Coding workflow {#coding}

1. **Read first:** [AGENTS.md](../../AGENTS.md), [PRINCIPLES.md](../../PRINCIPLES.md), the matching [Architecture](../architecture/index.md) page, then the code itself (PRINCIPLES §5).
2. **Build once:** `npm install && npm run build`; `./asha` runs `dist/` and never runs npm. Once per machine, for the browser tests in the gate: `npx playwright-core install --no-remove chromium-headless-shell firefox` (the pinned headless Chromium and Firefox; no gate run ever downloads them, [Testing](../testing/index.md#integration)).
3. **Test first,** injecting every collaborator (`tests/helpers/fakes.ts`, `tests/helpers/daemon-fakes.ts`); see it fail for the right reason, then pass.
4. **Keep the structure** (§10, §11): a folder per capability under `src/daemon/` with an `index.ts`; adapters chosen only in [`src/daemon/compose.ts`](../../src/daemon/compose.ts); failures through [`src/daemon/log.ts`](../../src/daemon/log.ts); a timeout on every remote call.
5. **Rebuild before a real run:** a running daemon does not reload; `./asha` warns (`… Run asha --stop to use this build.`), and `./asha --stop` picks up the new build.
6. **Commit on `main`** at every checkpoint, never branching or rewriting history (§1; the owner, 2026-09-30, record `agent-branches` (c): one agent at a time changes files, on `main`; the 28 agent branches made before this rule are kept until the owner says otherwise), as `type(scope): summary` (`fix(images/memory): …`, `feat(cli): …`, `test: …`), with no AI co-author trailer (the owner, 2026-12-01). Shortcuts go in the [debt register](#debt) in the same commit.
7. **Push to `origin`** with a short timeout; if it is unreachable, note it and carry on (§2; [verified](history.md#push)):

```sh
GIT_SSH_COMMAND="ssh -o ConnectTimeout=5" git push origin main
```

## Testing workflow {#testing}

Suites in depth: [Testing](../testing/index.md).

| Command | What it runs | Run it when |
|---|---|---|
| `npm test` | `tests/unit/`, all collaborators injected ([vitest.config.mts](../../vitest.config.mts)); its secret-scan tests need gitleaks, installed once per machine (`brew install gitleaks`), and its decider-launcher check Homebrew's Python 3.14 (`brew install python@3.14`) | Constantly |
| `npm run api:check` | each image that exports `api` from `images/<name>/src/api.ts`, or has a document and no such file (a failure): its code's document against the committed `images/<name>/openapi.json`, and against `openapi.released.json` for a break without a higher major (`docs/plans/chat.md` R6); `-- --write` writes the committed copy from the code; `-- --record` makes the checks and then copies each `openapi.json` to the tracked `openapi.released.json`, writing nothing for any image when one fails (R27). The gate's step after the static group | After changing an image's routes: run it with `-- --write`, and commit `openapi.json` with the code. Before the tag of a release: `-- --record`, committed, which `npm run release` requires of an image with an API ([the release steps](../deployments/index.md#release)). It finds nothing to check until an image has an API |
| `npm run scan:secrets` | gitleaks over a copy of the tracked files, the gate's step after the typecheck (`docs/plans/archive/oss-release.md` R5); given file names, over a copy of exactly those, with no git and including a file not yet added: `npm run test:affected` runs it that way on the changed paths | Before a commit that adds a file or a fixture, and before every push of a code change: `npm run test:affected` already runs it on the changed files, so the whole-tree scan by hand is for a change `test:affected` did not see; a test fixture is never a key-shaped literal (a sha256 hex or base64 string), it is computed (`createHash('sha256')…digest('hex')`, `Buffer.from(…).toString('base64')`) |
| `npm run test:integration` | `tests/integration/`: the real daemon HTTP server on loopback, fake runtime and model ([config](../../vitest.integration.config.mts)) | Routes, the wire protocol (`src/shared/protocol.ts`), the channel, the agent SDK, or the daemon's start or stop (`startDaemon`, `stopDaemon`: their fakes' call lists are asserted there) changed |
| `npm run test:agents` | `tests/agents/`: real agents, containers and model, one file at a time ([config](../../vitest.agents.config.mts)), all but the film crew team's two suites | Images, recipes, prompts, the SDK, or anything a model sees changed |
| `npm run test:film-crew-team` | The film crew team's two suites, `tests/agents/film-crew-fixture.test.ts` and `tests/agents/video-generation-fixture.test.ts`, the gate's step after the agent suite, bounded at 310 min ([config](../../vitest.film-crew-team.config.mts)) | The film crew's or the video generation team's images, recipes, prompts or packs changed |
| `npm run eval` | `tests/eval/`: the `./asha` CLI end to end, exact replies ([config](../../vitest.eval.config.mts)) | CLI or daemon lifecycle changed |
| `npm run demos:select` | After `npm run build`: which pattern demos the change since the last green gate touches, written to `tests/agents/results/selection.json` ([Testing](../testing/index.md#selection)) | In the gate, before the agent suite; by hand to see a selection |
| `npm run demos:record [pNN …]` | Each named pattern demo, or all 25, recorded beside its agent-suite run and promoted to `docs/patterns/videos/` when nothing refuses it; from a clean worktree of `main`, never in the gate ([Testing](../testing/index.md#videos)) | A demo's team, scenarios or page changed what its video shows |
| `npm run demos:reel` | The combined video of all 25, once all are promoted ([Testing](../testing/index.md#videos)) | After any demo is recorded again |
| `npm run check` | Typecheck, then all of the above; stops at the first failure | **Always, before calling anything done** |
| `npm run eval:routing` | Each model's routing decisions, every case, results in `evals/routing/results/`; the gate's own step is `npm run eval:routing:gate` (qwen3-8b-q4_k_m, `--held-out --gate`, since 2026-09-29) | Comparing models or channel instructions |
| `npm run report` | Recorded agent-suite tests to [docs/testing/agent-tests.html](../testing/agent-tests.html) | After a run you want to record |

Agent and eval tests are bounded at 20 minutes; hitting it is a failure, not a flake (§14.5). Nothing else uses a model server while they, a probe or the gate run — a live demo's daemon included, which the suite lock does not see: stop it first, and a run that had load beside it is void, kept as such and run again; so is a run the Mac slept through, which `pmset -g log` shows for its window (keep it awake with `caffeinate -s` and the lid open). Rules: the [test checklist](#check-test); proven guards: [Quality controls](../quality/index.md#guard-proofs). Results commits name their commit: `test results at 5b4e25c: agent suite 35/35`.

## Documentation workflow {#documentation}

1. **Same commit** as the code (PRINCIPLES §15). Start at [docs/index.md](../index.md).
2. **Edit the `.md`, never the `.html`,** following the [documentation contract](documentation.md#template) (callouts are `> [!KIND]` quotes such as NOTE or TIP), then `npm run docs` (or `npm run docs -- <section>/<page>.md`, relative to `docs/`).
3. **Mark gaps** with <code>TODO&#58;</code>; unbuilt work is only `<span class="badge planned">planned: <slug></span>` (§19). Correct visibly (§12).
4. **Check it:** `npm test` runs `tests/unit/docs.test.ts` ([checks](documentation.md#guard)); look at it in a browser, phone width too; pass the [documentation checklist](#check-docs).

## Adversarial review workflow {#review}

> [!DECISION] PRINCIPLES §18 (the owner's rule, 2026-09-27)
> **Every change — design, plan, code, tests, documentation — gets an adversarial review, by an agentic workflow, before it is reported done.** A change that touches code gets one short round from [`sdlc/`](../../sdlc/README.md) before it is done, and its long loop when the system owner next runs one ([AGENTS.md](../../AGENTS.md) §5); any other change gets one round, below. A plan gets two: the plan review and the completion review (§19).

- **Who:** a fresh, isolated agent given the diff and the charter — never one sharing the author's context (a forked agent carries the author's assumptions), and never a person *(the owner, 2026-10-12: "Adversarial reviews are agentic workflows, not human reviews.")*.
- **Charter:** (1) quality problems: defects, facts not matching the code, tests that cannot fail, docs no longer true, undeclared shortcuts (§20); (2) PRINCIPLES.md and AGENTS.md not applied, rule by rule; (3) material problems in security, observability, reliability, performance, cost or other liability (licences, privacy, legal).
- **Verify by running** (§5, §14): tests, the commands the change claims, a guard broken on purpose. Each material finding names **the earlier check that would have caught it** (§21).
- **One round** (a change that touches no code): fixes do not start a second review unless one is a new design; open-ended fault-finding never ends (PRINCIPLES §4), and the gate proves the change works.
- **Short now, long later** (the owner, 2026-11-06): a change that touches code gets one read-only round of `sdlc/code-review/code-review-review.md` — and of `sdlc/unit-tests/unit-tests-review.md` when `tests/unit/` changed — with the highs and mediums fixed; the multi-round update loops are deferred to the owner's convenience, each code commit listed by `npm run reviews:owed` (`D167` in `docs/plans/debt.md`) until a run recorded in `sdlc/long-reviews.json` converges or caps.
- **Dispositions,** exactly one per finding, none left open: **fixed** (every material finding, plus the named earlier check when cheap and general); **rebutted** with evidence — a command and output, a file line, a primary source ("I disagree" is not one); **declined** with a one-line reason when excessive, nit-picky or not material (taste, wording, speculative hardening), the author's call.

> [!WARNING]
> A finding about correctness, security, data loss or a principle is **never** declined.

The completing commit records the outcome in one of these forms (checkpoint commits before the review are fine, §2):

```text
Review: adversarial, 6 findings (3 fixed, 1 rebutted, 2 declined)
Review: adversarial, 0 findings
```

### Reviewer prompt template {#review-prompt}

Paste this into a fresh subagent and fill in the bracketed fields. Delete the kinds that do not apply.

<p class="pre-label">reviewer prompt</p>

<pre><code>You are the adversarial reviewer for one change to the asha harness repo at
&lt;REPO PATH&gt;. You did not write it. Find what is wrong with it; do not praise it.

THE CHANGE
- What it is meant to do: &lt;ONE-PARAGRAPH INTENT&gt;
- The diff: &lt;e.g. `git diff 719dad4..HEAD` or `git diff` for uncommitted work&gt;
- Kind: design / plan / code / tests / docs (any that apply)
- Plan, if any: docs/plans/&lt;slug&gt;.md

READ FIRST
AGENTS.md, PRINCIPLES.md and the principles/ and rules/ files the change
touches, docs/index.md, the checklists in
docs/project/workflows.md (section "Checklists"), and every file the diff
touches, in full, not only the changed lines.

YOUR CHARTER - report every instance of:
1. Quality problems: defects, facts that do not match the code, tests that
   cannot fail, docs that are no longer true, shortcuts not registered in
   docs/plans/debt.md.
2. Principles not applied: go through PRINCIPLES.md §1-§22 and AGENTS.md
   §1-§5 rule by rule, and name each one the change breaks.
3. Material problems in security, observability, reliability, performance,
   cost, or any other liability (licences, privacy, legal).

BY KIND OF CHANGE
- Design: is there a simpler design that reuses what exists (§7)? Is every
  new moving part justified in writing? Does anything add recurring cost?
- Plan: is every requirement unambiguous (no "fast", "simple", "support"),
  testable, and proven by an acceptance criterion? Is anything the owner
  would expect missing? Are only owner decisions left to the owner (§19)?
- Code: swallowed errors, fallbacks for impossible cases, unbounded remote
  calls or waits, global state, adapters chosen outside src/daemon/compose.ts,
  failures not routed through src/daemon/log.ts (§9, §10, §11). Would a
  failure at 3am be found by the documented query?
- Tests: does each new test fail when the thing it guards is broken? Prove it:
  break the code, run the test, restore. Assert on values and exact mock calls
  (§3). Any retry, skip, sleep or widened tolerance?
- Docs: is every claim true now? Run every command the docs show. Was the
  .md source edited and `npm run docs` re-run, with no hand edit to a rendered
  .html? Is the page linked from docs/index.md or its section index, does it
  follow docs/project/documentation.md, are gaps marked TODO&#58;, and is
  unbuilt work only a planned badge naming its plan (§17, §19)?

VERIFY BY RUNNING, NOT ONLY READING
Run `npm run check` (or the narrowest suite that proves your point, then say
which). Run the commands the change claims work. Do not modify the repo; if you
break something to prove a guard, restore it and show `git status` is clean.

REPORT
A numbered list. For each finding: material or not, the file and symbol, what
is wrong, the evidence (command and output, or quoted line), and the rule it
breaks. For each material finding, name the earliest check that would have
caught it (a unit test, a guard, a checklist item, a rule) and whether it
exists. End with the total count and every command you ran. Say "0 findings"
only if you ran the checks and found nothing.</code></pre>

After the review: give every finding its disposition, add the earlier checks worth adding, run `npm run check`, then commit with the `Review:` trailer.

### Completion-review prompt template {#completion-prompt}

The second review of a plan, before it is marked done: the reviewer prompt above with this block appended.

<p class="pre-label">completion-review block</p>

```text
THIS IS THE COMPLETION REVIEW OF docs/plans/<slug>.md
Besides the charter above, check the plan requirement by requirement. For
every R<n>, fill one row with evidence in every cell: a file and symbol, a
test name and its passing output, a durable docs page and section id.

| Req | Implemented (file: symbol) | Tested (test, run output) | Documented (page#id) |
|-----|----------------------------|---------------------------|----------------------|
| R1  | ...                        | ...                       | ...                  |

- A cell without evidence is a gap. Every gap is a material finding.
- Run every acceptance criterion A<n> (its command or test) and show that
  the result matches what the plan expects.
- Check the durable docs describe the behaviour as built, carry none of the
  plan's design, and no longer badge it planned.
- Check each debt id the plan retires is paid off in the code and marked
  paid in docs/plans/debt.md.
- For each scenario the build reshaped, or whose guidance moved a property
  to another participant, re-read its catalogue row and name which
  participant enforces each property the proof checks; a property that
  moved is amended in the catalogue and, where the pattern is weaker for
  it, registered as debt.
```

## Decision workflow {#decisions}

Owner questions go one at a time through `decisions/queue.json`, committed so every answer has history, never as a list in chat (PRINCIPLES §4, "How to ask"; the owner, 2026-09-27). `npm run decisions` serves it at a `127.0.0.1` address with a random token and writes answers back.

![The loop: an agent writes a record, the owner answers in the browser, the agent commits the answers unchanged, applies them, and marks each record applied.](decision-queue.svg)

1. **One self-contained record per decision,** with any list it depends on in its `details`: the question, what it unblocks (`blocks`), two to four paragraphs of background, two to four options with trade-offs, the recommendation and why, `compare` scores (0–3 per criterion, 3 = best), and a `flow` when a mechanism is decided. Before the record is committed, search the plans for requirements an option would contradict or amend (`grep -n` for the rule's words, e.g. `grep -n "another model\|pinned model" docs/plans/*.md`), and state each in the record's context and its details, and under each option it touches. A consequence, a score or a claim that only one option has a property is checked against every other option, and against the other records asked with it, and stated wherever it also holds. A drafted record is checked by the queue's whole test, `npx vitest run tests/unit/decision-queue.test.ts`, run over the queue with the record added — not by `validateQueue` alone, which skips the source and anchor checks — and the record is committed only when that run exits 0, the exit status read before the commit, never chained past it with `;`. Every claim a record makes about what the code or a plan does is traced through it and cited by file and line; every sub-question a plan leaves to the owner is asked, never settled in a record's context; when an answer is withdrawn, every pending record is searched for its id and for "you chose" and "your answer"; and the record's one-round review (§18) ends before it is committed, so the owner never answers an unreviewed record.
2. **In chat, say only** how many are waiting and to run `npm run decisions` in the harness repo.
3. **Commit answered records unchanged first** (§13), then apply each (`status: answered`): answer, decider and date into its plan or page (§19), and commit. An answer committed with other work is still unapplied: before reporting work done, list them (`jq -r '.decisions[] | select(.status=="answered") | .id' decisions/queue.json`) and apply each. Applying carries into the plan every step the record's context says the lead will take and every condition it sets, and a value the chosen option asked for but the answer left blank is asked for by a new record in the same commit. **When applying amends a requirement,** grep every criterion and requirement citing it across the plans (for agent-persistence R15, `grep -n "R15" docs/plans/*.md`) and fix each that the amendment contradicts, in the same commit; and apply the chosen option's words as given, narrowing none of them by analogy and widening none — a figure the option and the owner's text do not give is the applying agent's, said so under Decided, and never moves a figure the option gave — an owner's own text is quoted, and an action taken to apply it is recorded as the applying agent's decision, never as the owner's act: behaviour the option does not name is left out or queued as its own record, never written as the owner's answer — and an answer is applied only to the plan or page its option names; carrying it to another plan by inference is widening too, so that question goes back to the queue.
4. **Mark it applied** in the commit that applies it: `status: applied`, `appliedNote` naming where and the commit. While this repo's server runs, stop it by its pid first, once no record is pending. The lead, the plans index row and the commit message attribute to the owner only the owner's words; a requirement beyond them that the user sees is labelled the agent's and queued.

**Two writers, one file:** the server writes answers, an agent writes records. An agent edits `queue.json` only while this repo's server is **not** running, re-reads it just before writing, and writes it whole (temp file, then rename). Other repos run the same server with the same command line, so a server is this repo's only if its working directory is this checkout: list them with `for p in $(pgrep -f decision-queue/server.mts); do lsof -a -p $p -d cwd -Fn; done`, and stop one by its pid, never with `pkill -f`. The gate checks every record's shape and cited sources (`tests/unit/decision-queue.test.ts`).

**The server,** `tools/decision-queue/server.mts` (Node built-ins only; tests (`tests/unit/decision-queue.test.ts`)) with `tools/decision-queue/page.html`, whose API accepts only requests with the token and a `Host` naming the listener, against other OS users and web pages in the owner's browser (cross-site requests, DNS rebinding). The token changes every run, passes through an owner-only temporary file, and leaves the address bar once read.

> [!WARNING]
> It does not protect the file from programs running as the owner, which can edit `queue.json` directly.

## Debt workflow {#debt}

A sub-optimal implementation that keeps the project moving is acceptable; an untracked one is not (PRINCIPLES §20).

1. **Register it in the same commit** — a commit recording a FAILED run under a remedy rule names the entry it registers or extends, in its subject (`… — FAILED (D<n>)`), and adds or extends that entry in the same commit, the entry naming the run's commit and results file; a script that commits run results stops on a failure for this, never commits the results file alone (never rewrite such a commit, PRINCIPLES §1: the entry names the run instead) — in the debt register (`docs/plans/debt.md`): next id (`D1`, `D2`, …), what and where (deep links), why accepted, its cost while it stays, the payoff, the date — and, unless a plan retires it, its id on the plans index's "Open debt with no plan yet" line, with the register's counts. An entry that accepts a behaviour — and a probe's record or a decision record that reports one — lists under its cost every gate scenario that behaviour fails, and every failure mode its recorded attempts show, read from the rounds or the transcript, not the score or the checker's first line.
2. **Pay it off through a plan** naming the ids under "Debt retired"; its completing commit marks them *paid* — only when the evidence covers everything the entry lists under its cost and "still open"; what remains is narrowed into the entry, which stays open. A change that builds what an entry's payoff names re-reads that entry in the same commit.
3. **An undeclared shortcut found in review** is material: fix it or register it. A trade-off a code comment states — *a false report rather than a lost one* — is a shortcut: it gets its entry and a line in the durable page that describes the behaviour, in the same commit.

> [!WARNING] The hard floor
> An exploitable security hole, data loss or a swallowed error (§11) is fixed, never registered as debt.

## Checklists {#checklists}

With the gate and the reviews, these are this repo's automated assurance (PRINCIPLES §21); each item is checked by running or reading something. **When a defect escapes, sharpen the item that should have caught it;** delete items that no longer earn their place. The dated note of an escape goes on [Workflow history](workflows-history.md), never into the item.

### Plan ready {#check-plan}

- From the template (`docs/plans/template.md`), every section present, listed in the plans index (`docs/plans/index.md`).
- Requirements numbered, MUST / MUST NOT, no ambiguous word ("fast", "simple", "support", "etc.").
- Every retention, size, time or rate word has a number and a criterion that crosses it; a pattern plan projects `docs/plans/archive/orchestration-patterns.md` R11(h)'s demo gate-time sum from its scenarios' estimates and says what follows when it passes 600 s. Every computed bound is evaluated at its extremes (0 and its maximum) — a layout or motion rule at every size the page can produce, with the most items it draws, saying what happens where the rule cannot be met — and every wait bound is compared with the longest legitimate duration of what it waits for (a recipe's `messageTimeoutMs`, a turn's chained model calls), the client's own bound included — the page's 3,000 ms for a JSON request, `STREAM_IDLE_MS` for a stream. A step added to a stop path cites the stop constants (`src/shared/protocol.ts`; `timing.serverStopMs` in `src/cli/process-context.ts`), names every caller of the stop it changes (`grep -n "stopRecord(\|stopContainer(\|runtime.stop(\|daemon.stop(\|stopDaemon(" src`; and, for a new trigger of the daemon's stop, how the process then exits — `src/cli/main.ts` awaits `runCli` at top level, so a promise nothing settles exits 13), every timer or background job that takes a lock or resource the stop needs (and how the stop ends it), and what happens when a second stop reaches an agent already stopping, and sums its deadline, written out, against `serverStopMs` and every other plan's stop requirement.
- Every requirement named by a criterion, and every MUST in it mapped to an assertion of a named criterion of this plan or of a plan already built; every criterion a command or test with its expected result, run once against today's tree, and the plan page records each result, passing or failing for the stated reason. Every event or field a criterion or requirement names is defined in a requirement or in `src/shared/protocol.ts`, and every field a requirement reads comes from a record the plan lists. For every new variant of a union, the Inventory lists each exhaustive consumer (`const unknown: never`) and what an older CLI or daemon does on meeting it; for every new error class, the function that maps errors onto such a union (`classify` in `src/daemon/agents/index.ts`), so the error never falls to a catch-all such as `internal`.
- Every agent scenario a plan specifies is traced turn by turn: an agent's turn sees one message (the user's input, a call's question, or a gather with the message its call came from; `channelTurn` in `src/agent-sdk/channel.ts`) and the roster fixed when the turn started, so each value its reply, call or tool call must hold is shown to be in that message, in a file it reads back, or in a harness change the plan names; and its time is estimated as serial model turns against its own bound — for a pattern demo, orchestration-patterns R8's per-command bound, not the test file's — and inputs whose order an assertion depends on are sent in a fixed order, never at once; a premise-probe turn left below 3/3 and sent on to its recorded runs is registered as debt in the same commit; a premise probe gives each later turn the previous turn's recorded output, never a text the probe writes, and builds each member's persona with the daemon's own loaders from the folders it will build (or checks every probed request's tools against them) before a result counts, and a claim of what a scenario demonstrates — that an agent acts on a state, or that a value reaches it only one way — is backed by a probe turn or a control that shows it, and a pattern plan maps every change to its umbrella subsection's team, guidance, input, fault or assertion to a *set in its plan* marker or to R6's reshaping. A change to what the daemon sends a client — an event withheld, reordered or added on a stream — is traced through that client's own handler (`ConversationTracker`, `LaunchPrinter`, `WatchPrinter` in `src/shared/lines.ts`) and the line it then prints run, never assumed. A scenario added to an existing suite file is traced through every helper and checker the existing scenarios use in the shared home — daemon-run counts, container-name prefixes, log slices. A plan that moves where files live traces each user flow it touches (attach, then return unchanged) against the tools' own limits (`MAX_FILE_BYTES`, `not_text`). A check that no agent can know a fact without asking reads every text any agent is given — guidance, `prompt`, `description`, `team.json` — and has a fixture for each; and the orders or inputs a criterion enumerates include the one the real system produces, never only rotations of the expected answer.
- Every new refusal: at start, a criterion with the feature unused (the refusal must not fire); every status a route can answer is in the client's list of the statuses it handles; on a route, the route's response mode read in `src/daemon/server.ts` — a streamed route has already answered 200, so its refusal is an `error` event, not a status code; and every `/v1/` route answers 503, before its handler runs, once the daemon is stopping.
- Behaviour of a third-party library or tool is backed by a short probe against the pinned version, run before the plan is ready, covering every state the code under the claim is in when it meets that behaviour — a request body unread, part read and wholly read; a request the server ends before any byte of its answer and after its answer began, each request the page has open at that moment listed from the code. A probe's figure re-derived from its run's records commits those records or their sha256, and the derived file records its own commit, dirty flag and inputs; every documented form of a probe's run script is run once; a time read from a record throws when it cannot be read. A user-visible consequence a probe finds is the owner's decision record, not a line the planning agent adds to a requirement; the probe records each command's own exit status, never a pipe's, and probes how a listing command fails, since an empty listing reads as "none" — and, for a command run through a wrapper (`colima ssh`, `sh -c`, `npm run`), every exit status the code tells apart as the wrapper reports it; a listing the code reads item by item is probed with items coming and going between the listing and the read; every command the plan writes is run exactly as written, including one an amendment adds after the probes ran, and every container it has the daemon create carries `asha.home=<homeId>` so `reclaimScript` removes it. A setting the plan pins or forbids is pinned against its environment variable and any per-request field too, not only its command-line flag; a change that makes cached or batched model decoding more likely re-proves every exactly asserted reply cold and warm; a change to what the model sees (the request's text, its order, or the tools) runs `npm run eval:routing` twice on a diagnostic commit that applies the change to the real builders, before the plan is ready, and compares every case's actions (tool, addressee and text) with the baseline runs, not only its pass count, since a case that checks only the tool can pass or fail on a swap with no change in what the agent does; a baseline figure names its commit, and the code between it and the plan's base is compared. Every requirement of another plan, and every line of code, the plan cites is re-read at its current text before the plan is called ready, and a new check on a route or a record is searched for in every other plan (`grep -n "<route>\|<constant>" docs/plans/*.md`) and cross-referenced.
- A field added to a record that several code paths create (a conversation's state: its input, a re-send, an approved call's result) is set, or said not to apply, at every creation site, each found by `grep` — and the sweep greps the field's name across every module that builds or forwards the record for the wire, not only the sites that read it: a flag threaded into a type, a parser and a consumer leaves the one producer that serializes the record silent, and every piece then passes its own unit test while the feature never turns on end to end. An amendment that changes what a page or document holds, or a window a rule exempts, re-traces every scan, exception and criterion that reads it, and gives each changed bound a criterion case that straddles its edge. Likewise, a rule that counts the users of a shared resource names every lifecycle state a user is in — launching, online, restarting.
- A new persistent record lists its fields as an allow-list, with a canary test proving user text cannot reach it, the canary sent through every source a field is built from — an error's `message` quotes its input (`JSON.parse`, `SseProtocolError`). Every name a manifest, record or user supplies that becomes a host path is pattern-checked (an anchored pattern with no `/` and no leading `.`, and no reserved name such as `module.json`), written with exclusive create, and a criterion names refused values such as `../x`; a name that also becomes part of another name (a module id inside a tool's wire name) is checked against that name's pattern too, by calling the function that builds it. A command that deletes or replaces a folder another process reads as complete renames it first to a name nothing reads, then deletes it; a step that removes something other processes share (an image tag in the colima VM, a cache folder) lists every writer of it — including older copies of asha on the Mac, which take none of the new locks — and says what each does when the removal meets it; and a command that shares a lock or a cache with a running daemon, of this home or another sharing the model cache, names what it holds and for how long against what the daemon then waits for or refuses.
- A change to the launch path or to every message's path (a write, an fsync, a hold, the model request) states its measured cost against the latency baselines (`docs/plans/archive/enterprise-targets.md`) — every one of that plan's R1–R6, over every run its baselines table counts (multi-agent warm replies included), never a chosen subset; a new dependency has a Justification section (§7).
- No open question: owner decisions dated, the rest with the planning agent's reason; a record the plan calls queued is in `decisions/queue.json` (`grep -c '"id": "<id>"' decisions/queue.json` is 1). Out of scope, docs to update and debt retired filled in or "none"; every debt entry that names the plan (`grep -n "<plan>" docs/plans/debt.md`) is retired by it or named as a precondition.
- A plan amended during its build, or after it is done: a requirement added after done is written, and this checklist run on it, before its code is committed. Every MUST and criterion that states the amended behaviour is rewritten so none contradicts it (grep the plan for the old wording — its Decided, Steps and Durable-docs sections too — and the probe folder's README), and each criterion whose evidence was taken at an earlier commit is re-run at the amended code or says why its inputs did not change.
- The plan review is done, its outcome on the plan page; no status row, step or amendment list claims a review, or ticks a step, before what it claims is done.
- A criterion is ticked only when its stated command's output is its Expected, literally: a criterion met in substance — its file, count or line legitimately moved — stays unticked with that said, and its text is amended inline first if it is to be ticked; a criterion defined at the plan's last code commit (`<end>`) is ticked only once every code step is ticked or its remaining work deferred in a debt entry, which then fixes `<end>`. A claim that nothing uses a module is checked by a grep for its importers from outside it (`grep -rn "<folder>/" src | grep -v '^<folder>/'`), not for its symbols' names.

### Code change {#check-code}

- Tests first for every added, changed or deleted logic; each new guard seen to fail naming the offender (§3); every limit or bound (a size cap, a timeout, a count) crossed by a test — a name or path at its maximum length included wherever it is joined into another name or path, such as a partial file or a suffix. A timer or expiry on a record is cleared or re-checked at each change of that record's state. Every wait — on a stream, an event or another connection, not only a remote call — has a bound, and a test where what it waits for never comes while the stream stays healthy: heartbeats keep an idle bound from firing — including a peer's keep-alive: a bound on a stream is reset by what it waits for, never by a read, a comment or a ping.
- Every failure through [`src/daemon/log.ts`](../../src/daemon/log.ts) (tools outside the daemon log structured lines to stderr). No empty `catch`, floating promise or error turned benign; every `catch`, client code included, names its error and shows the real message (§11). A rule that stops a failure being reported or logged is tested where its trigger fires and the failure is real, which is still recorded.
- Run-time data files validated where read, the committed copy in the gate. A file a process and an agent both write names who writes it, when, and how a lost update is prevented.
- An explicit timeout on every call leaving the process; streams bounded by inactivity. Expected external failures return `{ ok: false, reason }`; throwing only for violated invariants (§11). Work the daemon starts in the background — a request not awaited by the call that began it — is also ended by the stop (abandoned, logged at warn) and waited for before the model servers stop, never only waited for.
- A check that selects or filters files by what git reports is tested against every way git can hide a file from it: an untracked or machine-local ignore file, `skip-worktree` and `assume-unchanged`, local config (`core.fileMode`), a link at or above a path, an inherited `GIT_DIR`, and a listing command that fails with empty output.
- A script that edits, records and commits stops at its first failing step (`&&` or `set -e`, never `;`) and re-runs the tests of the files it touched before its commit; a change to a model, a recipe, a bound or a page the tests read re-runs the whole unit tier first, in a clean worktree when the checkout holds paused work, since a value pinned elsewhere is not among the files touched. A probe or a suite that starts a background process (a `docker events` watcher, a kill loop) ends it on every path, and a failure of that process fails the run in its own words.
- A mechanical sweep (a rename, a move, a mass re-pin) is fail-loud and its coverage is asserted, not assumed: every search that defines the sweep's scope runs as its own step whose exit status and output are both read — a sweep command chained with `;` that dies midway leaves the later greps unrun and invisible; the old name is searched in every file class the change touches — code, tests, **prompts and other behavioral text the model reads**, manifests, docs, and the records deliberately left alone, each exclusion named in the commit — and a change that withdraws an element, a class or a sentence from a page (a rename of what a page draws is one) greps every suite that reads that page, the stage suites the local run never holds included: in the website, `tests/e2e/beta`, `tests/smoke`, `tests/prod` and `tests/beta` as well as `tests/e2e/local` and `tests/unit`, each hit asserted again where the fact is still drawn, never loosened; and the sweep's end state is proven by a command, never by a summary — `git grep -n <old-name>` over the live tree printing only the named exclusions.
- A change to what an agent says or is told — a team pack's recipes, prompts, member names, engine names, guidance — is not done until the affected real-model agent suites (`tests/agents/…`) have run green on the pinned models: the unit tier pins strings, not model behaviour, and a prompt that still teaches a stale name passes every unit test while the live team refuses every build. If such a suite cannot run when the change is committed, the commit says so in its own words — naming the suite not yet run — and it is never counted as verified until it has.
- No fallback for an impossible case, no defaulted environment or endpoint: a missing `ASHA_URL`, token or socket fails loudly (§9). No branch ignores an input it was given: an optional argument is used or refused on every branch, the one where the thing already exists included, and a test passes it on each.
- Capabilities behind interfaces, a folder each with an `index.ts`; adapters chosen only in [`src/daemon/compose.ts`](../../src/daemon/compose.ts); a single `readonly` props input; no module-level mutable state; request-scoped values as parameters (§10).
- A claim about how `llama-server` treats a request — slot choice, prompt cache, tokenization — is probed on every chat model family in [the catalogue](../../catalogue/), since tokenizers differ (one adds BOS, one does not); and a new route the daemon calls on it is answered by the fake model servers in `tests/integration/daemon.test.ts`, and run there before the gate, and every assertion that counts what a model server was sent — `launch_slot_` lines in agent-tools `two-models` — counts it too.
- Models pinned by Hugging Face commit sha and per-file sha256, GGUF or safetensors, licence verified for that revision with source and date; exactly asserted output deterministic (`chat.temperature: 0`), never loosened (AGENTS.md §3).
- No new dependency, moving part or recurring cost without a written justification (§7).

### Test {#check-test}

- Asserts values, shapes and exact mock calls: which collaborator, how many times, which arguments, nothing unexpected (§3). A fake or one-process runner that stands in for the daemon applies the daemon's own rules by importing them — the return-path check, the post budget, the collect's folder rule — never a copy of its own, and refuses where the daemon refuses; a wire-level helper (an HTTP client, a framing) is tested against a real server on the loopback for every method it sends a body with.
- Proven to fail, test by test, not file by file, and in each browser or environment it runs in, or the test says where it cannot fail — and a claim of several clauses clause by clause, each with a fixture that breaks it alone: the property each test names broken, its failure naming the offender, code restored, `git status` clean; inside an `sdlc/` update run, whose round's changes are not yet committed, the updater carries this proof as its workflow's ground rules say — one property broken, that test run alone, the file restored by the exact inverse edit and byte-identical to its copy from before the break, the failing output in the round's `evidence/`, the break never committed. A test that something is not logged compares every record logged across the action, never only the records with one name. A test that asserts a record another process writes — a container's line relayed through its own pipe — waits for it, bounded, rather than reading the log at once: the pipes are not ordered with the call that caused it. A changed measurement or probe script is run once before any record from it is cited, and each new check in it is seen to fail. A probe's pass checks are fixed before its first run; a change to them between runs is stated where the result is cited, and every run is re-graded with the changed checks.
- Deterministic: no unpinned clock, shared fixture, unmocked network or leaked global; a flaky test registered as debt names its case, its measured cause or says the cause is not measured, and the file holding the measurement; a test that lists a repo folder (`images/`, `teams/`, `recipes/`) keeps only the entries it means — directories, or one extension — since the owner's checkout holds files a fresh gate worktree lacks, such as macOS's `.DS_Store`; no retry, `.skip`, sleep or widened tolerance (§3, §8). The path under test provably ran (§14), each time it runs: what a user can do again in the same page or process — a second watch or demo, a reload — is tested done again there, asserting what the repeat draws, sends or logs, not only the text it prints; and a control's effect is asserted where the user is looking — a control that changes something elsewhere on the page is tested from a scroll position where that change is out of view, asserting the user sees it, and a control that moves the focus or scrolls the page is also tested double-clicked and with its key held, asserting nothing else fires.
- In a suite the gate runs ([table above](#testing)); deleted logic takes its tests with it. A test the public export ships reads no path `tools/oss/manifest.json` excludes — a case that needs one lives in an internal `*-tree` twin the manifest excludes, and `tests/unit/oss-test-reads.test.ts` checks it.
- Recorded agent-suite results name their commit, come from a clean tree, and are re-reported with `npm run report` (§13).

### Documentation {#check-docs}

- The `.md` edited, never the `.html`; `npm run docs` run; the docs guard green: `npx vitest run --config vitest.config.mts tests/unit/docs.test.ts`.
- Every claim true now and checked in the code — an API or event row read against its type in `src/shared/protocol.ts` and against its handler — every command shown run, every external fact with source and date (§12, §14); a change to what ships (a wording, a default) re-reads every page that says "shipped", "today" or "the shipped text" about it (`grep -rn "shipped" docs --include='*.md'`); a change to what a command prints, or when, re-reads every page that states it — the CLI reference's [streams](../cli/index.md#streams) table and summary, and the guide's transcripts — and every test asserting that output exactly, the eval and agent suites included, which run only on the machine: `grep -rn "stderr).toBe(\|stdout).toBe(" tests`; every measured figure cites the committed record it came from, or says it has none, and every record a page or a probe README names is committed — `git ls-files --error-unmatch <path>`; the repo ignores `*.log`, so a kept log is `*.log.txt` (§13); a debt is marked paid only when its evidence is committed; a security claim names the threat it covers and the one it does not.
- A change that adds or removes a test keeps its file's header comment true to what the file covers; `npm run docs` writes the header into [Testing](../testing/index.md#unit)'s unit table. A change that builds or retires a demo, or records a gate, re-reads every count and every latest-result it changes: `grep -rn "are built\|demos are built\|The gate at" docs --include='*.md'` and [Testing, latest results](../testing/index.md#results); a page's transcript names every line it leaves out of its results file.
- Every gap a literal <code>TODO&#58;</code> naming what is missing and who supplies it; code deep-linked by relative path, naming the symbol.
- A new page follows the [template](documentation.md#template), is linked from [docs/index.md](../index.md) or its section index, and the index describes it.
- No plan design on durable pages; unbuilt work only a planned badge naming its plan.
- Every SVG opened in a browser and readable at phone width (§3).
- Same commit as the change (§15); corrections visible (§12).

### Review {#check-review}

- The reviewer did not write the change, shares none of the author's context, ran the checks, listed the commands, and restored any guard breakage.
- Every finding has one disposition, none open, none declined on correctness, security, data loss or a principle. In an `sdlc/` loop, every count of them — fixed, open, deferred — is computed by a command over the round's `findings.json` and its outcomes, and every deferred id is in its debt entry, never counted by hand; a low counted already fixed is shown fixed in the code at HEAD, not only by a commit subject that names it, and a run's lows stay in the one entry its first deferring round opened.
- A change to `sdlc/` has every rule it adds or alters checked as `sdlc/README.md`'s "Changing a workflow" says — against PRINCIPLES.md, these checklists, the workflow's other steps and its folder's README, every rule it cites written here, every check reading a value something records — and its commit message names the `.qa/` run root of a real run of each workflow it alters — or names the runs that will verify it, whose roots a follow-up commit names before the change is called done (`sdlc/README.md`, "Changing a workflow").
- Every material finding names its earlier check; the cheap, general ones are added in this change (§21).
- A completion review's requirement table is on the plan page, evidence in every cell.
- Third-party code, network egress or actions with external effects come with a threat model: where egress is *enforced* (not only routed), supply chain, isolation of secrets, prompt injection and dangerous capability combinations, data leaving the machine, irreversible actions. A module's is on its page (its secrets, its egress, injection through its output, its consequential actions, what an agent could do with it), tested against fakes only, its cost approved in its manifest before any live call.
- Every "holds today" or "built" claim in a durable doc was verified by running it (§14); every recorded objective has a measurable definition or a TODO for one.
- Every decision record is decidable alone: no bare identifier, every term explained, every list it depends on in its `details`; a record whose option weakens an existing rule quotes the owner's words the rule came from. Every claim it makes about the code or a plan is cited by file and line; every sub-question a plan leaves to the owner is asked, never settled in the record's context; every consequence, every score and every claim that only one option has a property is checked against every option and against the other records asked with it; and when an answer is withdrawn, every pending record is searched for its id and for "you chose" and "your answer".

### Definition of done {#check-done}

- `npm run check` is green, with its counts (tests passed per suite) in the completing commit message, which carries the `Review:` trailer — and, for a change that touches code, names the short review's outcome (AGENTS.md §5; `npm run reviews:owed` lists it as owing its long loops, `D167` in `docs/plans/debt.md`); when a deferred long run completes, its outcome goes in `sdlc/long-reviews.json` and the commit naming it gives the converged or capped run (its timestamp and the final review's verdict): a PASS written by a reviewer started fresh for its round — its `nonce` the one the updater gave it; a sub-agent of the updater's session counts, the updater or a helper never does — over the run's whole scope, with no tracked change beyond the run's own (`dirtyPaths`), and whose `commit` is the last commit touching the scope: `git diff --stat <its commit>..HEAD -- <scope>` prints nothing. A verdict the updater wrote itself, or one over part of the scope, is no convergence; a run whose PASS left lows is named "converged with N lows deferred (debt <id>)", never a plain PASS; and a run stopped at its round cap is named "capped at round N with M mediums and L lows deferred (debt <id>)", which completes the change though it is no PASS (the cap: the owner, 2026-11-03).
- The docs are true ([documentation checklist](#check-docs)); a completed plan is checked off with its evidence, and a search of the plan page for `partial`, `waits`, `not built`, `open` and `in progress` finds none still said of a checked criterion, a step or the plan itself. Every owner decision the plan applied is marked `applied` in `decisions/queue.json`, naming where it went. A [release](../deployments/index.md#release) or a [publish](../deployments/index.md#publish) is cut only when no record is answered but unapplied: `jq -r '.decisions[] | select(.status=="answered") | .id' decisions/queue.json` prints nothing.
- Every shortcut is in the debt register (`docs/plans/debt.md`); retired debt is marked paid.
- Committed on `main`, with no AI co-author trailer (the owner, 2026-12-01).
- A push to `origin` was attempted; if unreachable, noted in one line (§2).

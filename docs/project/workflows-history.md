---
title: Workflow History
description: The dated notes behind the rules and checklist items of the asha workflows, moved off the Workflows page, saying when each was added or sharpened and what escaped to earn it.
---

# Workflow history

The dated notes that used to sit inside the rules of [Workflows](workflows.md): when a rule or a checklist item was added or sharpened, and the defect, review finding or owner answer that earned it. The rule itself is on the Workflows page and holds without its note; this page is the evidence behind it (PRINCIPLES §12, §21).

<div class="facts"><span>moved 2026-12-07</span><span>from: <a href="workflows.md">workflows.md</a></span><span>notes: 125</span><span>sources: the commits and reviews each note names</span></div>

> [!SUMMARY]
> - Every note is the dated text that stood in a rule's parenthesis or closing note on the Workflows page, moved here; the rule reads the same without it.
> - Notes are grouped under the workflow or checklist they came from, in the order of its items; an item is named by its opening words.
> - A new escaped defect sharpens the item on the Workflows page; its dated note goes here, not into the rule (PRINCIPLES §21).


## Coding workflow {#coding}

From [Coding workflow](workflows.md#coding).

- **Item 6, "Commit on main at every checkpoint, never branching or rewriting history (§1; the owner, …"**
  - from 2026-09-26 to 2026-09-29 the lead had run parallel agents on local branches without the owner's consent

## Testing workflow {#testing}

From [Testing workflow](workflows.md#testing).

- **"npm run scan:secrets"**
  - added 2026-11-30: the CC6 builder's tests held a sha256 hex as `keyHash` and a base64 `privateKey`, nobody ran the scan before pushing, gitleaks' generic-api-key turned the shared gate red at this step and cost the studio's GPU slot about 40 minutes; the lead computed both values in `6a7f76998`; `npm run test:affected` runs the scan from the same day, so a builder who runs the affected tests runs it
- **"npm run test:integration"**
  - added 2026-10-03: debt-paydown-2 added a start step and ran only the unit suite; the gate's integration run failed on two call lists
- **"Agent and eval tests are bounded at 20 minutes; hitting it is a failure, not a flake …"**
  - added 2026-10-09: demo-model-pico's first recorded runs went on through a closed lid's sleep, a model call stretched to 277 s
  - added 2026-10-09: the portal fixes' first gate run failed one time-bounded test while a live demo served the owner's demos beside it

## Adversarial review workflow {#review}

From [Adversarial review workflow](workflows.md#review).

- **Item 1, "Who: a fresh, isolated agent given the diff and the charter — never one sharing the …"**
  - amended 2026-10-12, the owner: "Adversarial reviews are agentic workflows, not human reviews."; this allowed "or a person"

## Completion-review prompt template {#completion-prompt}

From [Completion-review prompt template](workflows.md#completion-prompt).

- **"the closing note under the completion-review block"**
  - added 2026-09-29: patterns-phase-2's remedies moved P8's round bound from the writer to the strict critic and P24-b's later choices from the manager to the answers, each labelled a guidance change, until its completion review read the catalogue rows.

## Decision workflow {#decisions}

From [Decision workflow](workflows.md#decisions).

- **Item 1, "One self-contained record per decision, with any list it depends on in its details: the …"**
  - added 2026-10-08: record `demo-model-pico-next` first offered keeping failing demos on another model without stating orchestration-patterns R6, which forbids it
  - added 2026-09-27: record `plugin-bundled-licences` listed "the repository redistributes LGPL and GPL-licensed files" under option (a) only, though the plan made it true of (c), the option chosen; widened 2026-10-23, below
  - added 2026-10-02: a record citing an anchor in an unrendered `evals/` README passed `validateQueue`, and was committed and pushed with the test red, `7f81afc`, fixed in `8e8df26`
  - added 2026-10-23: record `workflow-schedule-runner` said a scheduled run's daemon exits when idle, though a launched team keeps it up, settled the time zone and missed runs in its context and scored its options unevenly; the owner answered it before its review found all three
- **Item 3, "Commit answered records unchanged first (§13), then apply each (status: answered): …"**
  - added 2026-10-11: `first-live-vendor-run`, answered 2026-10-02 and committed with unrelated work, sat unapplied for nine days, and its budget-scope correction and its two blank values were then missed in the first application
  - added 2026-10-10: `demo-videos-size`'s 125 MB folder was first split into 75 and 100 MB of the agent's own
  - added 2026-09-29: `agent-calls-forged-identity`'s "Not clear there is any value in that test case" was first written up as "the owner removed the case"
  - added 2026-09-28: the lead extended `prompt-prefix-routing`, whose option named prompt-prefix's routing rule, to agent-calls' R14, A6 and R18 in `c6a9c8d`
  - widening added 2026-09-28: applying `resume-reply-where`, whose option named the `asha --launch` that resumes an agent and one message, extended it as the owner's answer to message commands, interactive sessions, one line per message and a new exit code; narrowing added 2026-09-28: applying `login-name-refused` left cli-interactive A2 expecting `Olga` to be refused after the conversion made it `olga`, and made the answer's unconditional "a line telling you the ID that was used" `--verbose`-only
- **Item 4, "Mark it applied in the commit that applies it: status: applied, appliedNote naming where …"**
  - added 2026-10-10: three answers applied in `1627ef3` were left `answered`, so the page could still change them
  - added 2026-10-10: portal-demo-stop's server stop was first presented as the owner's suggestion
- **"Two writers, one file: the server writes answers, an agent writes records. An agent edits …"**
  - added 2026-09-29: a `pkill -f` meant for the harness's server also stopped another repo's

## Debt workflow {#debt}

From [Debt workflow](workflows.md#debt).

- **Item 1, "Register it in the same commit — a commit recording a FAILED run under a remedy rule …"**
  - added 2026-09-29: the rainbow's failing A11 runs were committed without one, D37; sharpened the same day after patterns-phase-2's eight FAILED runs were committed with their results file alone, three of them after D39 existed; the entry names the run instead, as D39 does
  - added 2026-09-29: model-streaming registered D38 without the index line, and the docs guard went red on the commit that recorded its gate
  - extended 2026-10-08: the demo-model-pico probe called a planner's 17 identical calls, stopped by the post budget, a budget overrun rather than a loop; added 2026-09-29: D31 accepted a routing behaviour and did not say that it failed the agent suite's `off-role`; D30 described one task-shaped case as a hand-off when its recorded rounds end the turn `ToolCallInvalid`, which takes an agent off its channel
- **Item 2, "Pay it off through a plan naming the ids under "Debt retired"; its completing commit …"**
  - added 2026-09-29: agent-calls proposed D24 paid while the model still relayed first, and D24 said the routing step was not added after it was
- **Item 3, "An undeclared shortcut found in review is material: fix it or register it. A trade-off a …"**
  - added 2026-10-08: the portal's report hold stated its Firefox cases only in `client.ts`; found by its second review

## Plan ready checklist {#check-plan}

From [Plan ready checklist](workflows.md#check-plan).

- **Item 3, "Every retention, size, time or rate word has a number and a criterion that crosses it; a …"**
  - added 2026-09-29: patterns-phase-2's first draft left the sum to its completion review, though its own estimates crossed it
  - added 2026-10-09: portal-scene-chat R5c was swept only at roomy canvases, and on the portal's stacked 300 px canvas its robots raced through each other for the whole watch
  - added 2026-10-10: portal-demo-stop's R1 answered one JSON body after a stop of up to about 70 s
  - added 2026-09-28: agent-persistence R10's post-checkpoint grace, the whole seconds left, was 0 s after an ack at 64.9 s — a SIGKILL logged as a loss — and its 65 s ack wait was shorter than the memory recipe's 120 s turns
  - added 2026-10-01 by portal's plan review
  - `stopContainer` added 2026-10-01: extension-modules' re-read listed the callers of `stopRecord` and missed `disconnect`, which calls `stopContainer` directly
  - added 2026-09-28: agent-persistence R10 put a 30 s ack wait in front of an agent drain that was already 65 s, past the CLI's 90 s, and against persistent-macos R20's schedule; callers added 2026-09-29: its amendment missed `disconnect`'s stop of one agent and a team rollback racing the daemon's stop
- **Item 4, "Every requirement named by a criterion, and every MUST in it mapped to an assertion of a …"**
  - added 2026-09-29: agent-persistence's bounded-stop MUSTs were tested only by a draft plan's criterion
  - added 2026-09-28: agent-persistence R10's "stop delivering" had none, and hid a second turn started during the stop
  - added 2026-10-11: two plans were set ready with no such record
  - added 2026-09-28: agent-persistence A8 expected a `settled` event nothing defined, and R8 read a `previousHandle` no record held
  - added 2026-09-28: a `settled` `ConversationEvent` crashed `ConversationTracker.handle`, and every older CLI's
  - added 2026-10-02: decider-tool's launch refusal would have reached users as `✗ internal: …`, found by its amendment's review
- **Item 5, "Every agent scenario a plan specifies is traced turn by turn: an agent's turn sees one …"**
  - added 2026-10-02: patterns-phase-3's probe offered P15's clerk and P22's helper their extra tools without the four file tools, found only when the folders were built
  - added 2026-10-03: patterns-phase-4's draft said its members acted on the board's state, which its own control C2 contradicted, found by its plan review
  - both added 2026-10-02: patterns-phase-3's answer turns were first probed on asks the probe wrote, and its departures were unmapped, found by its plan review
  - added 2026-09-29: patterns-phase-2 built P10 with its no-majority turn 0/3 and no entry, found by its completion review
  - added 2026-09-29: agent-persistence's p20-b was checked against the 1,200 s test bound and sent its four messages at once
  - added 2026-09-28: orchestration-patterns' first demo drafts asked a manager to report a price its last turn could not see, a clerk to post text it could not see, a writer to count rounds across turns, and a lead to consult a handle launched in the same turn
  - added 2026-10-03: patterns-phase-5's draft withheld the no-reply at a stop expecting the closed-stream line; the CLI would have printed a daemon-defect line, found by its plan review
  - added 2026-10-03: the same draft's p20-a would have given p20-b's checker four `daemon.started` and its container prefix to another team's member
  - added 2026-09-30: agent-files' folder per upload left a binary attachment unreturnable
  - added 2026-09-29: the rainbow's checker read only the guidance, and A11's nine orders were rotations of the rainbow that left out the handle order the supervisor really asks in
- **Item 6, "Every new refusal: at start, a criterion with the feature unused (the refusal must not …"**
  - added 2026-09-30: agent-files' upload could answer 429, which the CLI's list left out
  - added 2026-10-01: portal's draft expected a second `POST /v1/stop` to be logged by its handler
  - added 2026-09-28: agent-persistence refused every daemon start inside a git tree with persistence off, and answered a full record with HTTP 409 on a message stream that had already sent 200
- **Item 7, "Behaviour of a third-party library or tool is backed by a short probe against the pinned …"**
  - added 2026-10-10: portal-restart's step 2b probed only the first and applied it to a message's stream
  - added 2026-10-11: re-read figures rested on a temporary folder; a script's default form never ran; a NaN time was written as null
  - added 2026-10-11: demo-videos' thread starting over at each restart
  - added 2026-10-01: portal's P5 probed only a body part read, and the plan first generalised the result to every refusal
  - added 2026-10-03: debt-paydown-2's prune read `colima ssh`'s own exit 1 as the lock script's, so every busy prune failed; its probe Q2 had used `exit 1` itself and could not see it — found by A6's first trial, probe Q4
  - the same plan's container inspect failed when a churned container vanished, found by A6's second trial
  - added 2026-09-29: demo-selector's git probe logged `tr`'s status, and a `git diff` against a missing tree exits 128 with empty output
  - added 2026-09-30: agent-files' R3a rollback, run as written, started the agent image's entrypoint instead of `rm` and removed nothing; its first correction had no `asha.home` label; and R10's label read-back was amended in without running
  - added 2026-09-28: prompt-prefix's review found `--cache-reuse` forbidden only as a flag, its env variable and per-request field open; exact replies not re-proved though cached prompts already changed a temperature-0 reason in the routing eval; and a fan-out baseline from before the current server flags; routing added 2026-09-28: prompt-prefix's premise probes proved the cache and the templates but not routing, and the build found at step 8 that no shared-prefix request keeps the routing eval's `claim` case, after steps 3–7 had been built
  - added 2026-10-01: portal R8b specified a content scan of uploads without naming agent-files R2's planned one
  - added 2026-09-28: agent-persistence cited an SDK stop path and an `asha.memory=true` label that other commits had replaced
- **Item 8, "A field added to a record that several code paths create (a conversation's state: its …"**
  - added 2026-10-02: patterns-phase-3's budget was left at its default on a re-sent message, found by its completion review
  - added 2026-11-01: agent-calls R4's `noPass` reached the recipes, the member options, the SDK persona and the protocol type but not the daemon's streamed welcome (`agentStream`), so the modeler's step members ran with the pass tool offered; the seam had no test below a real daemon-and-image run — the integration welcome test now asserts the flag, and it fails without the fix
  - added 2026-10-11: demo-videos' R3 made the thread start over, and R5's scan still read the last document only
  - added 2026-10-10: portal-demo-stop's R3 counted online agents only, while a launch holds its model server's endpoint before its agent is online
- **Item 9, "A new persistent record lists its fields as an allow-list, with a canary test proving …"**
  - added 2026-10-01 by portal's plan review
  - added 2026-10-01: extension-modules' `tavily-search` passed its id pattern and could never have been granted, since `moduleToolWireName` refuses `-`
  - added 2026-09-28: extension-modules R28 took an archive's file name from its manifest and copied to it unchecked
  - added 2026-10-03: debt-paydown-2's prune was first said never to run beside a build, while the installed 0.1.1 builds without its lock, found by its plan review
  - added 2026-10-02: decider-tool's removal first deleted in place, and its install held the model cache's lock through a 30-minute pip bound, found by its amendment's review
- **Item 10, "A change to the launch path or to every message's path (a write, an fsync, a hold, the …"**
  - added 2026-09-29: prompt-prefix measured memory-crowd and the fan-out only, and model-streaming's A8 named single-agent replies only, while a warm reply to two agents had been over R1's 4 s since prompt-prefix's gate, D44
- **Item 11, "No open question: owner decisions dated, the rest with the planning agent's reason; a …"**
  - added 2026-09-29: patterns-phase-2 called a drafted record handed over while no queue held it
  - added 2026-09-30: agent-files never named D20, whose entry says it must be paid before that plan
- **Item 12, "A plan amended during its build, or after it is done: a requirement added after done is …"**
  - added 2026-10-09: portal-scene-chat R5c was built first and its figures fitted to the code's own sweep
  - added 2026-09-30: agent-files left a 200 s bound in its durable-docs list and a superseded verdict in a probe README
  - added 2026-09-29: prompt-prefix's amendment left R1, R5 and A11 contradicting it, and cited step-7 and latency evidence from before it
- **Item 13, "The plan review is done, its outcome on the plan page; no status row, step or amendment …"**
  - added 2026-10-01: portal's question-6 amendment said its review was recorded before it ran, as its plan review had already found once
- **Item 14, "A criterion is ticked only when its stated command's output is its Expected, literally: a …"**
  - added 2026-11-15, by the one-round review of the bookkeeping of nonneural-3d-modeler-removal and openai-compatible-endpoint: eleven criteria were ticked at a stand-in `<end>` while step 9's rounds 2–3 were neither run nor deferred, and A3 was ticked with its foreign-Host case in a file its command did not run
  - added the same day: D78's correction said the decider package was used by nothing, though the licences and host packs import its constants

## Code change checklist {#check-code}

From [Code change checklist](workflows.md#check-code).

- **Item 1, "Tests first for every added, changed or deleted logic; each new guard seen to fail naming …"**
  - added 2026-09-30: agent-files' completion review, finding 3, a 242-byte returned name crashed the CLI
  - added 2026-09-28: cli-interactive's `/watch on` waited for a reply on the channel view with no bound, since the view's heartbeats kept it alive
  - added 2026-09-29: model-streaming's gateway re-armed its idle bound on every network read, so llama-server's `:` pings every 30 s could hold a stalled call forever
  - finding 1 of the same review: a claimed upload still expired
- **Item 2, "Every failure through src/daemon/log.ts (tools outside the daemon log structured lines to …"**
  - added 2026-10-08: the portal's first fix of a reload's false report stopped every report once `beforeunload` fired, and a page that stays after it — a navigation answered 204 — never reported again; found by its review
- **Item 4, "An explicit timeout on every call leaving the process; streams bounded by inactivity. …"**
  - added 2026-09-29: D44's prompt-store request could hold a stop 55 s
- **Item 5, "A check that selects or filters files by what git reports is tested against every way git …"**
  - added 2026-09-29: demo-selector's code review found four of these that selected a changed demo once
- **Item 6, "A script that edits, records and commits stops at its first failing step (&amp;&amp; or set -e, …"**
  - added 2026-10-02: patterns-phase-3's `b0c349a` was committed after a failed step, with a page test red
  - added 2026-10-10: demo-model-pico's move left P20's checker bound and the demo selector's model list red until the gate
  - added 2026-10-02: a planning probe's leftover kill loop killed a later run's container an hour on
- **Item 7, "A mechanical sweep (a rename, a move, a mass re-pin) is fail-loud and its coverage is …"**
  - added 2026-11-01: the modeler rename's recipe grep died on a shell error after the first file class, the spec writer's prompt kept `"engines": ["csg"]`, and the gap was invisible in the truncated output
  - added 2026-12-07: web `0147e6b` removed a card's `.host-state` chip and its short review diffed `tests/e2e/local` and `tests/unit` alone, so Beta's `hosts.spec.ts` case b still read it and would have stopped the gated push after Beta's deploy; found by the completion review of `97b7610..88c2692`, H1
  - added 2026-11-01, same escape: the commit said "every live reference follows" from a sweep that had stopped early
- **Item 8, "A change to what an agent says or is told — a team pack's recipes, prompts, member names, …"**
  - added 2026-11-01: the modeler rename's spec writer answered `"engines": ["csg"]` exactly as its prompt still said, refusal-retry included, temperature 0 — every unit test green, the first user build dead
- **Item 9, "No fallback for an impossible case, no defaulted environment or endpoint: a missing …"**
  - added 2026-09-30: agent-files' completion review, finding 2, a persisted team's saved files dropped when the space existed
- **Item 11, "A claim about how llama-server treats a request — slot choice, prompt cache, tokenization …"**
  - added 2026-09-29: D44's first store request, a text prompt, worked on Qwen 3 and took the warm slot on Ministral 3
  - added the same day: the store request's routes reached the gate unanswered, and eight integration tests failed at `a272af1`
  - the next gate, at `fef014a`, failed there: 4 tasks served, 3 chats

## Test checklist {#check-test}

From [Test checklist](workflows.md#check-test).

- **Item 1, "Asserts values, shapes and exact mock calls: which collaborator, how many times, which …"**
  - added 2026-11-30: the gate at `6a7f76998` refused the model-training director's post of `/channel/card/release`, `file_refused`, which the one-process twin runner had accepted with no rule; and the agent SDK's `createHarnessFetch` sent a `DELETE` body with neither `Content-Length` nor chunking, which node:http's server answered with a bare 400, a case no test sent
- **Item 2, "Proven to fail, test by test, not file by file, and in each browser or environment it …"**
  - added 2026-10-08: a portal test run in Chromium and Firefox failed before its fix only in Firefox, and the commit said both
  - added to: 2026-10-02, patterns-phase-3's completion review found three tests green with their property removed, in files whose other tests had been proven; clauses added 2026-10-03: patterns-phase-4's completion review removed six clauses of P11's checkers with every fixture still green
  - added 2026-10-23: the update workflows forbade every such edit until the one-round review of 5fab2cb6, its finding 11
  - added 2026-10-03: `modules-sandbox.test.ts` read the egress proxy's `egress.connection` the moment the module's call returned, and patterns-phase-5's gate at `f158f6f` failed there
  - added 2026-09-29: `measure.mjs`'s new checks were marked fixed before they had run
  - added 2026-10-01: extension-modules' P6 loosened its check between runs 1 and 2 and credited the pass to its frame change alone, found by the amendment's review
- **Item 3, "Deterministic: no unpinned clock, shared fixture, unmocked network or leaked global; a …"**
  - added 2026-10-23, by the one-round review of `4a4d532e`: three rows registered a time-out with neither
  - added 2026-09-29: `agent-exit.test.ts` failed on `images/.DS_Store` on main while every gate passed
  - added 2026-10-08: the portal's scene drew only a page's first watch, though Run demo's test ran a demo twice in one page and checked its notes alone; found by the owner
  - added 2026-10-09: the launch view's Choose set a form 900 px above the list, so it seemed dead, while its test read the form's values; found by the owner — and its first fix, focusing Launch, let a double click or a held Return launch, found by its review
- **Item 4, "In a suite the gate runs (table above); deleted logic takes its tests with it. A test the …"**
  - added 2026-12-06: the clone of `36f1385c1`'s export failed 13 shipped unit tests, and of `53a39eba3`'s an integration test reading `join(REPO, 'modules', PACK)`, found only by `oss:check`

## Documentation checklist {#check-docs}

From [Documentation checklist](workflows.md#check-docs).

- **Item 2, "Every claim true now and checked in the code — an API or event row read against its type …"**
  - added 2026-09-30: agent-files' completion review, finding 6, a route described as doing what its handler does not
  - added 2026-09-29: agent-calls' variant 2 left D24, Testing and Models calling variant 0 the shipped text
  - added 2026-09-29: the login-name ID line, printed without `--verbose`, left both saying stderr held only `✗` and `⚠` without it
  - added 2026-09-29: model-streaming's deltas on `--verbose` stderr left the eval's two-agent test expecting stderr without them, found only by review
  - added 2026-09-27: staging and failure-rate figures from an uncommitted investigation were stated as fact; sharpened 2026-09-29: prompt-prefix's step-9 and gate records cited logs the repo ignored
- **Item 3, "A change that adds or removes a test keeps its file's header comment true to what the …"**
  - added 2026-10-08: the portal's fixes added five tests across two files and left both rows stale; found by their second review; the row generated from the header since 2026-12-06
  - added 2026-10-03: patterns-phase-4's completion review found two counts of built demos and the latest-results table three gates stale

## Review checklist {#check-review}

From [Review checklist](workflows.md#check-review).

- **Item 2, "Every finding has one disposition, none open, none declined on correctness, security, …"**
  - added 2026-10-23, by the one-round review of `4a4d532e`: a new entry, D84, split the code review's round-2 lows from D82, the run's entry, and listed three that commits had fixed without naming them, and one the review had closed as a duplicate; and, the same day before that, a local model's run reported 426 of 469 findings resolved, which was false; and D79 listed 47 ids as the s2 code review's deferred lows, of which 41 were among the review's 88 open lows and 6 were findings it had closed, 2 as duplicates and 4 refuted; the review's other 47 open lows were not in D79, which was corrected the same day to hold all 88. *Corrected 2026-10-23: this said D79 "registered 47 of the 96 lows it deferred", a count by hand that took the 96 lows of every status for the deferred ones, and every id in D79 for a deferred low;* counted with `jq -r '.findings[]|select(.severity=="low")|.status' "$f" | sort | uniq -c` and `awk '/^### D79 /,/^### D80 /' docs/plans/debt.md | grep -oE '^\| R1-[A-Z]+-[0-9]+' | cut -c3- | while read -r id; do jq -r --arg id "$id" '.findings[]|select(.id==$id)|.status' "$f"; done | sort | uniq -c`, with `f` the s2 run's `.qa/code-review/20261017T0416Z-s2-modules/round-1/review/findings.json`
- **Item 3, "A change to sdlc/ has every rule it adds or alters checked as sdlc/README.md's "Changing …"**
  - added 2026-10-23: 5fab2cb6 amended both update workflows, named no run, and forbade the break that proves a new test can fail
- **Item 6, "Third-party code, network egress or actions with external effects come with a threat …"**
  - added 2026-10-02, extension-modules R22
- **Item 8, "Every decision record is decidable alone: no bare identifier, every term explained, every …"**
  - added 2026-10-01: portal's `portal-attachments` draft explained the credential deny list without the owner's "it can't upload any local credential files"
  - added 2026-10-23, from the one-round review of the V1.0 records: record `workflow-schedule-runner` said a scheduled run's daemon exits when idle, though a launched team keeps it up, settled the time zone and missed runs in its context and scored its options unevenly, and its answer was then withdrawn while record `workflow-name` was pending; the [decision workflow](workflows.md#decisions), rule 1

## Definition of done {#check-done}

From [Definition of done](workflows.md#check-done).

- **Item 1, "npm run check is green, with its counts (tests passed per suite) in the completing commit …"**
  - the cap added 2026-11-03, by the owner's direction; the rest added 2026-10-23: the same run reported a unit-test loop converged on rounds it graded itself; the `sdlc/` update workflows now check a PASS before they stop. *Amended the same day by the one-round review of 5fab2cb6, its findings 14 and 20: this said "a PASS another session wrote, at that commit", which shut out the sub-agent the workflows start, could not be checked from `findings.json`, and could not hold for the commit that completes the change.
- **Item 2, "The docs are true (documentation checklist); a completed plan is checked off with its …"**
  - added 2026-09-29: cli-interactive's A8 was checked off still labelled "partial", found by its completion review
  - added 2026-09-29: prompt-prefix reached its completion review with two answered records never marked applied
  - added 2026-10-23: v0.2.7 shipped `decider/` on 2026-10-18, `146b71c9`, below the bar the owner's answer to `decider-release` set, while that record was answered but unapplied

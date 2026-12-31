# The gate and the test suites

The detail behind [AGENTS.md](../AGENTS.md) §2 (§1, §3) and §3.

## The gate

The gate runs only on `.nvmrc`'s Node major, 24, and refuses any other before its first step (node-24-upgrade's
completion review, F3, 2026-12-01). On the studio that is asha's own verified Node, put first on `PATH` as
`.local/nodejs/node-v24.22.3-darwin-arm64/bin` in the home folder (the shared `/opt/homebrew/bin/node` is another project's 22.13.1);
on the dev Mac, nvm's default since 2026-12-01.

The gate is `npm run check`, fourteen steps (lint → unused code → format check → typecheck → secret scan →
API check → unit → integration → build → demo selection → agents → the film crew team → eval → routing). **It runs whole
only before a release or publish, and may be run selectively once after several plans are completed together; a
change is otherwise done when the tests it affects are green** (the owner, 2026-11-28: *"You should run full gate only
before a release or publish, and you may selectively do it after completing multiple plans together."*, record
`gate-affected-tests-default`). The affected tests are the unit tests related to the changed files
(`vitest related <files>`), each changed integration test file itself, the static checks on those files, and the secret scan of those files (no model, and no browser test started; what stops a launch reached another way, and what does not, is below):
`npm run test:affected` runs the unit tests, ESLint, knip, Prettier, the typecheck and the scan (knip whole-project
when code, `package.json`, knip's config or a tsconfig changed; the typecheck whole-project when a TypeScript file, a
tsconfig, `package.json` or `package-lock.json` changed, since types come from the dependencies too; and, whenever
anything changed, the guards: each unit test whose recorded reads of the tree hold a changed path, present or deleted
(`tests/unit/tree-reads.json`, `tools/affected/tree-reads.mts`), given the files git does not track yet too, since a
guard that lists the tree with `git ls-files` or `git grep` passed a new file and went red once it was added (2026-12-11, `687f33907`;
`tools/affected/new-files.mts`; git run by a shell line that does not begin with it, or by a child program, is not seen). The unit config's setup file watches each test file's
reads (a file read, stat'd or listed, git run in the checkout, a program given a path in it, `util.promisify`'s forms
included; tests/unit/tree-reads-watch.test.ts proves the watch itself) and fails the file when it
read a path its line does not hold, so the record is never behind a test that ran (`npm run tree-reads -- <files>`
rewrites their lines, committed with the change; a run narrowed by `-t` or a test's line never narrows a line, and a
case a file skips itself, as off macOS, only adds to it: tests/unit/tree-reads-reporter.test.ts); a read the setup file cannot see carries the line
`// whole-tree guard:` and runs for any change. The record replaced a reading of the tests' text that missed more than
40 tests (the short code review of 2026-12-06, R1-DESIGN-001 and R1-DESIGN-002); the gate at `0501a43` failed on ten
guards no affected run had chosen, among them network-sites, log-privacy-guard, decision-queue, node-version,
plan-citations, tap-commands, no-display-wake and shipped-files; eight commits from 2026-11-20 to 12-06 repaired a
format, docs or knip check an earlier one left red at head, `.qa/process-review-2026-12-06/report.md`,
opportunity 4), so the scan cannot be forgotten (and the
relay's integration test, `tests/integration/cloud-relay-paths.test.ts`, for a change under `src/daemon/cloud/`,
`src/daemon/apps/`, `src/daemon/jobs/`, `src/shared/` or to `src/daemon/compose.ts`: the web plan stage-e2e.md, R20;
the public export leaves it out, so in the published tree `test:affected` prints a note naming it and runs the rest,
and an integration guard absent that the manifest ships fails the run: debt D355, `tools/affected/select.mts`;
and the daemon's, `tests/integration/daemon.test.ts`, about 50 s, whose lists of the control routes and of a watched
channel's stream must follow every route and event added, for a change to `src/daemon/server.ts`,
`src/daemon/compose.ts`, `src/daemon/repo/routes.ts`, `src/shared/protocol.ts`, `src/shared/sse.ts`,
`src/shared/lines.ts` or under `src/daemon/channel/`, `src/daemon/agents/`, `src/daemon/model-gateway/`,
`src/daemon/run-models/` or `src/cli/`), and runs it
as `npm run scan:secrets` given the changed paths (`tools/oss/scan-secrets.mts`), a copy of exactly those files, so it needs no git (the coding team's
containers have none) and sees a file not yet added, which the scan of the tracked files, the gate's step, does not
(about 20 s; a test fixture is never a key-shaped literal, it is computed, as `docs/project/workflows.md#testing` says:
2026-11-30, `6a7f76998`, and the scan joined `test:affected` the same day), and any integration, agent or eval suite whose own
code, recipe or image changed, on the studio when it loads a model: of these `test:affected` runs a changed integration test
file alone, and its last lines name each other changed test file, and a helper or fixture only integration tests use
(`NOT RUN: …`, then `passed, but for 1 file not run`). An integration test that drives a browser is named too, never started: no
browser runs on the Mac outside asha's VM, headless included (the owner), so the gate on the studio runs it (the VM cannot
yet: `tests/helpers/browser.ts` knows macOS's browsers alone). It is known by its imports (`tools/affected/test-graph.mts`),
and every step is given an empty browsers folder besides (`tools/affected/run-steps.mts`). The folder stops a launch that
finds its executable through `PLAYWRIGHT_BROWSERS_PATH`, as `requireBrowser` (`tests/helpers/browser.ts`) does, in a
process that inherits the step's environment; it does not stop a `channel:` or an executable given by another path. A
guard holds those (`tests/unit/portal-guards.test.ts`, 2026-12-11): every launch site under `tests/` and `tools/` passes
`executablePath: requireBrowser(` and names no channel. A child started with an environment that drops the variable is
held by neither. One that signs code is named off macOS; until 2026-12-11
a changed integration test was passed over without a word (`0d2f0c807`). A plan's whole-gate step is met by the one
shared gate run after the plans finished with it. The film crew team's step, `test:film-crew-team` after `test:agents`, runs its two
fixture suites (`film-crew-fixture`, `video-generation-fixture`) under a 310 min bound, three times their 103 min in
studio run 24, and `test:agents` leaves them out (the owner's answer of 2026-11-26, record `crew-suites-gate-bound`, option (a)).

**The parked applications' agent suites** are left out of the deployment gate by one list, `tools/parked-apps.json`, read
by `tools/parked-apps.mts`: the owner's ruling R297 of 2026-12-19 (*"The only application tests we should be running now
are for Image Generation and Chat applications, because those are the only live applications. We will pick up the other
application work much later."*) and the owner's ruling of 2026-12-29 (*"Model training, coding team, and video generation
applications are all NOT yet active in production. We should exclude those from deployment gates, for now."*), each
with the application's files and what brings it back. The list parks the film crew (`film-crew-fixture.test.ts`), video
generation (`video-generation-fixture.test.ts`, `video-generation-workflow.test.ts`), model training
(`model-training-twin.test.ts`) and the coding team (`coding-team.test.ts`, `coding-team-images.test.ts`), all in
`tests/agents`. Nothing is deleted: the unit and integration tests of these applications stay in, and every other agent
suite stays in too, including `coding-isolation.test.ts` (isolation of an agent is safety, not an application),
`csg-checker` and both image-generation suites. `vitest.agents.config.mts` leaves the listed files out;
`tools/gate/steps.mts` still lists `test:film-crew-team`, and when every suite of that step is parked the gate shows it
as parked with the ruling, starts nothing for it and never calls it passed (its history outcome is `parked`). Every
agent-suite run and every gate run prints one line naming the rulings and how many files it leaves out, and
`ASHA_ALL_APPS=1` runs everything. `tests/unit/parked-apps.test.ts` asserts the list exactly, that every listed file
exists, that no core, Chat or Image Generation file is on it, that the agent config leaves out exactly those files and
that `ASHA_ALL_APPS=1` brings them back. An agent runs it as `npm run -s check:quiet` (`-s` leaves out npm's banner): a line
per step and, for a failure, its digest and the path of its log. A person runs `npm run check`, which streams every
step and times it, with a table of times at the end, or `npm run check:report`, which also opens a live page; all
three are one runner, `tools/gate/` (docs/testing/index.html#gate). The film crew's default check is
`npm run -s check:quick` — lanes 1 and 2, the unit and contract lane and the mock integration lane, with the
static checks, finishing within 20 minutes and naming the lanes it runs (docs/plans/archive/film-crew-v2.md R3); it is not
the gate and proves no rung's end-to-end run, so `npm run check` still runs at each rung's completion. Its steps'
bounds guard a hang, so they add to 34 minutes, not 20: lint's is 20 minutes, 2.4 times the 499 s `npm run lint`
alone took on the dev Mac at a load of 25 to 107 (209 s at 11 to 14, 260 s at 14 to 25, 2026-11-27; the studio's
is 132 s; it was 5 minutes until then), the unit suite's 8 and the integration suite's 6 (`tools/gate/steps.mts`). The secret scan, `npm run scan:secrets`, needs
gitleaks 8.30.1 to below 9 (`brew install gitleaks`; tools/oss/secrets.mts). The unit suite, `npm test`,
needs Python 3.14 (Homebrew's at `/opt/homebrew/bin/python3.14` on the Mac, `brew install python@3.14`; on Linux, the
Coding Team's Alpine image, the `python3.14` of the PATH, `apk add python3`, through `hostPython314()` of
`tests/helpers/host-platform.ts`): the decision
model's interpreter, which `tests/unit/dependencies.test.ts` compiles `decider/launch.py` under, and which the
product itself installs only with the decision model. It also needs, once per machine and again whenever that lock changes, `npm run wheels:fetch -- modules/model_training/python/train --python 3.13`, the one setup step that reaches the network: it caches the model training pack's `train` wheels, from which `tests/helpers/train-python.ts` builds that environment offline, and `model-training-delta` fails naming the command without it (model-training-team mt6m, the lead's call of 2026-11-29; docs/testing/index.md#unit). **The suite also runs on Linux** (D277): a test of behaviour only
macOS has leaves itself out through `skipOffMacOS('<key>')` of that file, its key one of `MACOS_ONLY` and named in D277,
and `tests/unit/host-platform.test.ts` fails on any other skip and on a program the machine lacks (`zsh`, `curl`, `zip`,
`jq`, `openssl`, `perl`, `lsof`, `gitleaks`, and on Linux procps-ng's `ps`, GNU `tar` and `timeout`, and `/bin/dash`),
naming each with its install. The modeler_3d checker's tests — its checker, rasterizer and
preparer, kept after the retired team (`tests/unit/modeler-3d-checks.test.ts`) — run its Python under `python3.14 -I`, which also needs numpy and
Pillow in Homebrew's own site-packages (`brew install numpy pillow`; `-I` ignores the user site, so a
`pip install --user` does not count) — a test of that file names the formulae when either is missing. The demo selection, `npm run demos:select`, records
which pattern demos a change repeats (docs/testing/index.html#selection).

**GitHub's job runs none of these suites** *(the owner, 2026-11-29)*. The public repository's
`.github/workflows/check.yml` runs only the checks that do not depend on the machine — `npm run lint`,
`npm run lint:unused`, `npm run format:check`, `npm run typecheck` and `npm run scan:secrets`, none of which needs
Python, a browser, a GPU or a model (oss-release R26). The unit and integration tests, which on 0.2.8's first runs
failed 37 and 48 of 12,186 on GitHub's runner (3 CPUs, 7 GiB, a fresh home folder, Node 24) for its memory, its speed and
its missing tools, run only here: in the gate before every publish, and in `oss:check`'s clone. A test that
reads the machine's memory, home folder, load or installed tools is made hermetic (an injected figure or path), never
tuned to a runner. **The job runs on a push to `main` and on a pull request, never on a tag** *(the owner, 2026-12-30)*:
a release pushes `main` and its tag at one commit, so `main`'s run is the release's. A run that failed with "The job was
not acquired by Runner of type hosted" ran no step: GitHub had no Mac free, so re-run it (`gh run rerun <id> -R Simply-Autonomous-AI/asha`).

**A shipped test reads nothing the public export leaves out** (oss-release R12; PRINCIPLES §21, after the clone of
`36f1385c1`'s export failed 13 unit files and that of `53a39eba3` the integration test cloud-relay-paths, each found
only by `npm run oss:check`). `tests/unit/oss-test-reads.test.ts`, in `npm test` and `test:affected`, checks against
`tools/oss/manifest.json` each shipped unit test's recorded reads (`tests/unit/tree-reads.json`); the text of each that
lists the tree (`.` or a folder holding an excluded path in its line), for a path built from the repository's root
(`join(ROOT, 'evals', 'probes', …)`); and the text of every shipped integration and agent file, which have no record
(recording them would run a daemon, browsers and models), for any path made of strings, comma-separated runs of them
or a name bound to one (`join(REPO, 'modules', PACK)`), a statement read whole across Prettier's line breaks, a
template after a name it does not bind, `new URL('../…', import.meta.url)`, and a root taken by `resolve`,
`fileURLToPath` or a name joined from another root (`const MODS = join(REPO, 'modules')`). A case that needs an excluded path moves to an internal
`*-tree` twin the manifest excludes; an exception is listed in the test with its reason. A test that lists the tree and
asserts an exact table holding an excluded entry, or a path built from a helper's parameter, an imported root or
`process.cwd()`, is still found only by the clone (debt D356). `shipped-files.test.ts`
also refuses an AWS account id in a shipped file where its context shows one (an ARN, an ECR host, an S3 bucket's
host, after "account"),
which the marker scan finds only with the private markers file.

The linter and the formatter, `npm run lint` and `npm run format:check`
(docs/quality/index.html#lint), are the gate's first links (since
2026-10-14, plan docs/plans/archive/lint-format.md), with the unused-code check between
them, `npm run lint:unused` (knip, docs/quality/index.html#unused; since
2026-10-17). Check each file you write or
rewrite with `npx eslint <file>` and `npx prettier --check <file>` before the
gate does; `npm run format` writes the formatting.

## The suites that run real agents (PRINCIPLES §3)

The portal's browser tests need playwright-core's pinned browsers, installed
once per machine: `npx playwright-core install --no-remove chromium-headless-shell firefox`.

Two tiers run real agents, and both are part of the gate:

- `npm run test:agents`, the agent suite (`tests/agents/`): single-agent and
  multi-agent scenarios, with real agents in their containers, through
  `./asha`, the daemon and the real model — all but the film crew team's two,
  which `npm run test:film-crew-team` runs, the gate's step after it;
- `npm run eval` (`tests/eval/`): the `./asha` CLI end to end.

`npm run eval:routing` measures each model's per-message decisions without
containers; it is not in the report. Its gate step, `npm run
eval:routing:gate` (the last step of `check`, since agent-calls R18,
2026-09-29), runs every case and held-out case on `qwen3-8b-q4_k_m` but
those taken out as debt D30, and fails on any below 3/3.
`npm run report` renders every recorded agent-suite test and its output to
`docs/testing/agent-tests.html`.

## Deterministic where the gate asserts

A recipe whose output the eval asserts exactly must decode deterministically
(`chat.temperature: 0`). If an upgrade changes that output, re-verify and update
the expectation — never loosen the assertion (§8). This applies to local models:
no gate suite uses a hosted model, and no suite reaches the network — the unit
and integration suites refuse any connection but loopback, and module tests run
against fakes (extension-modules R17, R20); a vendor is reached only by the
opt-in `npm run live:modules`.

## Model-loading runs on the studio

*(The owner, 2026-11-03: "Run all GPU intensive workflows on the studio
server." It followed an eval on the dev Mac on 2026-11-02 that shared the GPU
with two llama-servers left by a killed daemon, so its timings were void.)* On
the owner's machines — the dev Mac (an M4 Pro, 48 GiB) and the studio (an M3
Ultra, plan `studio-gate`) — every run that loads a model runs on the studio,
never on the dev Mac. **One exception** *(the owner, 2026-11-25, record
`ladder-measure-on-dev-mac`)*: a model ladder's small rung — one whose peak
fits a 48 GiB machine — is measured once on the dev Mac when it is entered and
again whenever it changes (plan `model-ladder`, R22). That run loads the one
model and nothing else, and is a measurement, never gate evidence. That is: the gate whole (`npm run check`, whose
`test:agents`, `test:film-crew-team`, `eval` and `eval:routing:gate` steps load one), `npm run
test:agents`, `npm run test:film-crew-team`, `npm run eval`, `npm run eval:routing`, `npm run eval:studio`, `npm run test:train`,
`npm run demos:record`, a probe that serves a model,
`./asha` with a daemon that serves one, and a review loop's warm-up of a
locally served model (`sdlc/`). The steps that load none — lint, unused code,
format, typecheck, the secret scan, the unit and integration suites, the build,
`demos:select` and the docs — run anywhere. Elsewhere, one machine runs all of
it, as this file describes.

Until `npm run check:studio` (plan `studio-gate`) is built, a studio run is by
hand: from a checkout there synced from a commit of this one, `.git` included
and never while a commit is being made, so its commit and dirty flag are that
commit's; the run detached there, so a lost connection does not end it; and
only its recorded results (`tests/agents/results/`, the evals' `results/`)
brought back and committed here, as any run's are. The studio's GPU is shared
with another project, whose lock marks it in use: start no model-loading run
while it is held, and check again before each — the wait is by hand, and an
asha run does not take that lock itself (debt D147). A reviewer or helper agent
follows the same rule: its model-loading run on the dev Mac is void as
evidence, though a finding it reads from the code stands.

**One model-loading run on the studio's GPU at a time** *(the owner,
2026-11-26, record `studio-gpu-sharing`, option (a); the owner had said earlier
that day: "Not every ASHA job run requires all the memory of the host. You
should be able to run some steps concurrently.")*. At most one model-loading
run uses the GPU at a time, whether or not it takes the lock (an asha run takes
none, debt D147); the lock, where a run takes it, marks one in use. Work that
loads no model — compiles, downloads, the unit and integration lanes, VM
creation — takes no lock and runs beside a model-loading run, and beside
other such work, whenever the studio's memory and CPU fit, each recording what
ran beside it. The evidence: a second generating model on the GPU cut the film
crew's 27B from 21 to 2 tokens a second in its run 21, so a run beside another
one would measure the sharing, not the model.

**The studio's run queue** *(2026-11-25)*. A studio run is queued in the
queue that lives on the studio, in the `ds41-q4-gguf` checkout in the owner's home
folder there:
`bgqueue-enqueue.sh --name <name> --expected <s> --bound <s> --cwd <checkout>
-- <command…>` queues one task, and `bgqueue-go.sh` runs every queued task in
name order, detached, with `--no-stop` and `--no-restart` for a test of the
queue itself. The queue stops the DeepSeek 4.1 server that this harness's own
sessions are served from before the first task and restarts it after the last,
and it **keeps it down while any task runs**: a guard stops within five seconds
any `llama.cpp-deepseek41` server that appears mid-run, because a video pack's
`animate` peaks at about 66 GiB and a server raised beside it has the OS kill
the module (code 137, surfacing as `module_unavailable` — the eleventh run of
D1, `docs/film-crew/demo-01-baseline-clip.md`). This queue is internal
tooling, not asha's product surface: it is named here and nowhere under
`docs/`.

**asha does not use that folder** *(the owner, 2026-11-25, record
`studio-tests-before-asha-scheduler`: "ASHA needs to manage its own lifecycle
management of model servers coming up and down for ASHA's use as needed. The
[studio folder's] scripts, server, and models should NOT be used by
ASHA at all. If ASHA tries to start and that server is busy running, then ASHA
likely won't have the resources to run most flows and we should see
failures.")*. asha's own code never reads, starts or stops anything there, and
the work that builds asha's own model serving — plans `asha-vm`,
`model-ladder`, `model-builds`, `resource-scheduler` and
`model-training-team` — does not queue its runs in that queue: a model-loading
step runs only when it fits in the memory free beside that server as it
stands, and one that does not fit fails or waits for a window the owner gives
(option a of that record). The queue above stays the film crew's runs' own, as
that record's chosen option says.

**asha's own admission** *(plan `resource-scheduler`, since 2026-11-26)*. The
daemon now refuses, by itself, a model-loading start that does not fit beside
what it can see: a tenant declared with `asha --set-tenant`, and any other
process it has seen at over 1 GiB, are counted as not free, and the start fails
`insufficient_resources` naming them
([Models](../docs/architecture/models.md#admission)). It sees no foreign use of
the GPU — only memory — so the lock above stays a hand rule for runs made
outside asha, and a run beside the tenant is still recorded with its
neighbours.

**The studio's permanent tenant** *(the owner, 2026-11-03)*. The other
project's model server — a llama-server serving its own model — is a permanent
tenant of the studio's GPU: it neither takes nor waits for the lock, and an
asha run works around it. Never stop, restart or reconfigure it; it is not
asha's, though the agent suite's margin check names every llama-server not its
own, the tenant always among them, and says to stop them. Its load is
intermittent and nothing measures it yet, so a studio run's timings may carry
its contention, and no run can show they do not. A timing failure — a missed
bound, or the agent suite's slow-call margin — is therefore reported red, as
any failure is, with the tenant named as a possible cause; it is never fixed by
loosening the bound, and a re-run that passes is reported beside it, never in
its place. The same case red in two runs is the code's to explain. Its first
measured cost, at `9bbe8bac` on 2026-11-03: an agent-suite chat call of
48,637 ms against the 45,000 ms margin, and the real Text-to-Image workflow
871 s against 331 s at `239a0d08` without the tenant (debt D147).

**The studio's DeepSeek tenant and the video runs** *(the owner, 2026-11-07,
for `docs/plans/archive/video-generation.md` R22; written 2026-11-15)*. A second
llama-server on the studio, serving DeepSeek 4.1 (`llama.cpp-deepseek41`,
201–228 GiB resident when up), is not asha's either: no harness code, test or
agent stops, signals, restarts or reconfigures it. The video team's launch
holds 227 GiB (19 + the `video` floor's 199 + asha's own VM's 9), 291 GiB
while the studio's 64 GiB shared `default` VM also runs (asha-vm R10; 314 with
colima's 96 before asha's VM, 2026-11-26), and its `vace`
rung needs 283 GiB on its own (312 before its experts became Q8_0,
2026-11-17), so it cannot run beside that tenant: **the
owner stops it** before the video plan's studio runs (P1, the video agent
suites, D3 and the studio evals), by this grant. The studio tests' preflight
(`tests/studio/video-preflight.ts`) never stops it: it refuses to start,
naming the tenant as the likely holder and the owner's action, while any
llama-server is up but the permanent tenant above and a Pico eval server, and
records `vm_stat` and `ps -o pid,rss,command` for every llama-server not the
harness's before and after the run. A P1 run with it up is void for its
times; its footprints, being the process's own, stand.

**The Coding Team on asha's own code** *(plan `coding-team-on-harness`, R4;
the owner, 2026-11-28, for the two folders)*. The studio keeps two clones of
this repository. The install folder (`asha/harness` in the home folder) is where asha is
built and runs from, and changes only by a pull and a build. The coding folder (`asha-coding/harness` in the home folder)
is the team's. `tools/studio/coding-team.sh` moves accepted work between
them, on asha's own Node 24, and never forces a push or rewrites history:
`start` launches the team under the GPU lock above; `cycle [--yes]` is the
procedure; `status` shows each folder's commit and the lock; `stop` stops the
team's channel and releases the lock. `cycle`, after a run is accepted:

1. refuses while a task is still in progress, and refuses a coding folder
   that is not clean or not on a branch;
2. prints the commits the git server lacks and the files they change. It
   refuses a forbidden path (the rules files, `decisions/`, `catalogue/`
   and the film crew's files), so a change to these goes in by hand, never
   through the team. It lists apart, without refusing, the code that runs on
   the studio or supervises the team;
3. runs the checks each changed file has: `vitest related` for code, the
   docs guard for `docs/`, a parse for a script. They run in the coding
   folder, after `npm ci` there when its lockfile changed since the last
   one. A red check stops it before the push;
4. pushes after one confirmation (`--yes` skips the question, not the
   summary). When the git server has moved, it runs `git pull --no-rebase`,
   then the checks and the confirmation again on the merged tree;
5. stops the team's channel, and the daemon when no other channel has
   agents;
6. pulls the install folder, runs `npm ci` when the lockfile changed, and
   builds all or nothing: a failed build returns the install to the last
   commit that built, and stops there;
7. relaunches the team and reopens the portal.

## One full gate at a time

Only one full gate runs at a time on one machine: two agent suites on one GPU slow
model calls past their bounds (debt D19), and a unit or integration run (the
docs guard included) beside an agent suite slows its timed launches past theirs
(the `01f037a` failure, docs/testing). `/tmp/asha-agent-suite.lock` enforces
it both ways (debt D20, 2026-10-03): the agent suite and eval configs
hold it for their run (a second one fails naming the holder pid; a dead
holder's lock is reclaimed) and, once they hold it, wait up to 300 s for
every unit or integration run still registered; the unit, integration,
live and screenshots configs register themselves in
`/tmp/asha-light-runs/<pid>` first, then refuse to start while it is held
(`tests/helpers/suite-lock.ts`). When
refused, wait; never delete a live holder's lock or registration. Not
enforced (debt D29, narrowed): any other load — `npm run build`,
`npm run docs`, a probe — which registers nothing, so do not run those
beside an agent suite.

**A whole-suite unit run refuses a loaded machine** *(debt D298, paid 2026-11-30)*. The unit config's
`globalSetup` `tests/helpers/refuse-unit-load.global.ts` refuses to start `npm test`, `npx vitest run` and the
gate's unit step while the machine's one-minute load is over 1.5 times its cores (21 on the 14-core dev Mac, 48 on
the 32-core studio), saying `unit suite refused: load <x> is over <bound> (1.5 × <n> cores); start it when the
machine is quieter. Nothing ran.` It only refuses: never wait inside it or re-run into a pass, start the suite
when the load has fallen, and a load that rises after the start is not held. A run of named files
(`vitest run tests/unit/a.test.ts`) is never refused. Detail: docs/testing/index.md#unit-load.

## A gate run from a worktree

A gate or test run that needs its own checkout runs from a detached worktree of
a commit (no branch, nothing committed from it), in a new folder named for the
run, never one reused (a copy into a reused folder followed an old `harness`
symlink and overwrote another worktree on 2026-09-29). It needs nothing beside
it: every test resolves paths from the repository root, and
`tests/unit/isolation.test.ts` fails on one that does not. *(Until 2026-10-12
the folder had to be named `harness`, a real directory, beside a link to each
other repository a decision record cited; debt D9,
paid that day.)*

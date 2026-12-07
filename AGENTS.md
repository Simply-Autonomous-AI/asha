# AGENTS.md — `harness`

Canonical rules for this repo, kept to what every session needs; the detail is
in [`rules/`](rules/README.md), [`principles/`](principles/) and
[`sdlc/`](sdlc/README.md), opened when a task reaches it. `CLAUDE.md` is a
pointer to this file.

**[PRINCIPLES.md](./PRINCIPLES.md) is loaded with this file** (CLAUDE.md imports
both; opencode loads it via `opencode.json`) — a one-line index; open a principle's file
in `principles/` when a task reaches it. These apply to every task:

- **Verify every assumption** before acting on it or reporting it as fact: run
  the command, read the file, log or primary source
  ([§5](principles/05-evidence.md), [§12](principles/12-external-facts-decay.md)).
- **Run the thing you claim:** a claim about a command, a case or a class is
  checked by running exactly that; a green summary is not evidence
  ([§14](principles/14-run-the-thing.md)).
- **Fix the root cause:** never skip, suppress or route around a failing check
  ([§8](principles/08-fix-it.md)).
- **Fail loudly:** no fallbacks for impossible cases, no swallowed errors, and
  every wait and remote call bounded ([§9](principles/09-consistent-behavior.md),
  [§11](principles/11-surface-every-error.md)).
- **Tests and docs are part of the change** ([§3](principles/03-test-coverage.md),
  [§15](principles/15-documentation-is-part-of-the-change.md)).
- **Decide and keep going;** ask the owner only through the decision queue, one
  decision at a time ([§4](principles/04-bias-for-action.md)).
- **Done means reviewed:** every change gets its agentic review — for code, one
  short review now and its long `sdlc/` loop when the system owner runs it (§5)
  ([§18](principles/18-adversarial-review.md)).

## 1 · What this repo is

**asha** (Autonomous Simple Harness for Agents), the SimplyAutonomous.AI agent
harness. `./asha` posts messages to named agent channels, watches them, and runs
the daemon, which starts colima, runs agent images in it, carries the channel
between agents and the user, and brokers every model call to open-weight models
served on the host by llama.cpp. Everything runs locally; a granted module's
container reaches only its manifest's hosts, and a team pack's install only the
package registries its manifest lists, from a container that holds no source
([rules/containers.md](rules/containers.md)). Build once with
`npm install && npm run build`; `./asha` never runs npm. Docs:
[docs/index.html](./docs/index.html). Install, status, portal and objectives in
full: [rules/project.md](rules/project.md).

**Objectives (the owner, 2026-09-27):** (1) local first; (2) every significant
multi-agent pattern, demonstrated; (3) extensible by drop-in modules; (4)
enterprise grade. New work toward them is a plan in `docs/plans/` before it is
built (PRINCIPLES §19).

## 2 · Scope of the principles

- **§1** — no deploy path; commit and push freely. **The gate is
  `npm run check`**, run whole only before a release or publish, or once after
  several plans finish together; a change is done when the tests it affects are
  green (the owner, 2026-11-28); its steps and suites:
  [rules/gate-and-tests.md](rules/gate-and-tests.md). **An agent runs it as
  `npm run -s check:quiet`** (a line per step, only a failure's digest); people use `npm run check`.
- **§2** — origin is a private server, only sometimes reachable (`git remote get-url origin`).
- **§7** — recurring cost is **$0**: models run locally. A paid model API or a
  hosted service needs a written estimate and the owner's approval first; a
  second model backend or container runtime needs a written justification first
  ([rules/models.md](rules/models.md)).
- **§11** — every daemon failure goes through `src/daemon/log.ts`.
- **§12** — model licences, revisions and digests, and llama.cpp and colima
  behaviour, are recorded with source and date in docs/architecture/models.html.
- **§22** — there is no CDK infrastructure here.

## 3 · Rules specific to this repo

One line each; the full text and history are in the linked file.

- **Models** are pinned by Hugging Face commit sha and a sha256 per file (a
  hosted model by its exact vendor id), under a commercially permissive licence
  or one the owner lists, verified for that exact revision and agreed to by
  each user at their first launch that uses it (plan `licence-agreement`); GGUF or safetensors only; and only the
  harness writes the cache, verified and promoted atomically —
  [rules/models.md](rules/models.md).
- **Model serving runs on the host** (llama.cpp, Metal on Apple Silicon);
  **agents run in colima**. One program at pinned commits: Homebrew's, or an
  engine compiled from the commit `engines/<id>.json` pins, each with its
  analysis on record and verified within 90 days — [rules/models.md](rules/models.md).
- **Agent images** are rebuilt from the tree under test and tagged by its
  digest; anything that runs one names the exact tag —
  [rules/containers.md](rules/containers.md).
- **Agents never reach a model server directly:** every call goes through the
  harness, authenticated by the run's token —
  [rules/containers.md](rules/containers.md).
- **Nothing guesses an endpoint or an environment;** the CLI's daemon auto-start,
  announced only with `--verbose`, is the owner's one deliberate exception —
  [rules/containers.md](rules/containers.md).
- **A recipe is the whole agent:** one image, one model or one model ladder,
  and its bounds; the command line never names an image.
- **Lint and format:** `npm run lint` (ESLint: type-checked typescript-eslint
  and SonarJS, every rule on), `npm run lint:unused` (knip: a file, export or
  dependency nothing uses) and `npm run format:check` (Prettier), the gate's
  first three links. An exemption is the owner's decision, made in
  `eslint.config.mjs` or `knip.jsonc`, never an `eslint-disable` comment —
  [docs/quality/index.html](./docs/quality/index.html#lint).
- **Deterministic where the gate asserts:** never loosen an assertion; no gate
  suite uses a hosted model or the network —
  [rules/gate-and-tests.md](rules/gate-and-tests.md).
- **Every hand-run `docker` command names asha's own VM** (`docker --context colima-asha …`)
  and never changes the current context or touches another colima profile; touch
  only what you created and labelled, and never stop colima, but by `asha --resize-vm`
  (asha's own VM alone; the owner, 2026-11-28) and for the owner's
  recorded exception of 2026-11-27 for two commands only: asha-vm's A5, A22 and
  A23 may delete asha's own VM and list, read-only, the `asha.home` containers in
  the shared one —
  [rules/containers.md](rules/containers.md).
- **One agent at a time changes files, on `main`, in this checkout** — no agent
  branches. Never copy whole files over the checkout; re-read a shared file
  before writing it, and merge — [rules/working-on-main.md](rules/working-on-main.md).
- **One full gate at a time on one machine,** enforced by
  `/tmp/asha-agent-suite.lock`: when refused, wait; never delete a live holder's
  lock or registration. Not enforced: never run `npm run build`, `npm run docs`
  or a probe beside an agent suite (debt D29). A gate run from a worktree
  follows [rules/gate-and-tests.md](rules/gate-and-tests.md).
- **On the owner's machines, anything that loads a model runs on the studio,
  never on the dev Mac** *(the owner, 2026-11-03)*: the gate whole and every
  suite, eval, recording, probe or daemon that serves a model; the steps that
  load none run anywhere. Start no model-loading run there while another runs
  or the studio's shared GPU lock is held; work loading no model may run beside
  one when memory and CPU fit, recording its neighbours (the owner, 2026-11-26,
  `studio-gpu-sharing` (a)); never stop
  its permanent tenant, the other project's model server,
  and report a timing failure red with the tenant named as a possible cause,
  never re-run into a pass; an agent's
  model-loading run on the dev Mac is void as evidence, but for a model
  ladder's small rung measured there (the owner, 2026-11-25) —
  [rules/gate-and-tests.md](rules/gate-and-tests.md#model-loading-runs-on-the-studio).

## 4 · Documentation, review, plans and debt (PRINCIPLES §17–§21)

- **Docs:** edit `docs/**/*.md`, then `npm run docs`; never edit a rendered
  `.html`. Sections, contract, guard and generated pages:
  [rules/docs.md](rules/docs.md).
- **The renderer and stylesheet are pinned:** `tools/docs/render.mts` sha256 `d0e24be3332fbba79f852650a3edf05d3075872887fb7c8c8a6eacbfea11f5d5` and `docs/assets/docs.css` sha256 `8893ea720d173dc2f3a31459a36b47652902c6d7409a66258c9d38072638f4f4`,
  checked by the docs guard; a change to either updates its hash here in the
  same change.
- **Review (§18):** §5 below for code; for any other change, the one-round
  prompt and the checklists in
  [docs/project/workflows.html](./docs/project/workflows.html#review).
- **What to work on next:** `docs/plans/priorities.md`, one ordered list across
  harness and web; a plan not on it is parked. `HANDOFF.md` is the runbook for
  the item in flight. Older goal and hand-off documents live in git history only.
- **Plans (§19):** `docs/plans/index.md`, from
  `docs/plans/template.md`.
- **Debt (§20):** `docs/plans/debt.md`.
- **Owner decisions (§4):** records in `decisions/queue.json`, never a list in
  chat, answered in the browser with `npm run decisions`; rules in
  [docs/project/workflows.md](./docs/project/workflows.md#decisions).
- **Assurance (§21):** amend the checklists in docs/project/workflows.html when
  an escaped defect shows one is missing an item.

---

## 5 · Adversarial review of code changes — the `sdlc/` workflows

*(The owner, 2026-10-11, amended 2026-10-12, -16, -17, -23, 2026-11-03 and
2026-11-06; its detail moved to [sdlc/README.md](sdlc/README.md) on
2026-10-24.)* A change to code — anything
under `src/`, `images/`, `harness-images/`, `modules/`, `portal/`, `decider/`,
`tools/`, `tests/` or `evals/`, the `asha` launcher, or `package.json`,
`tsconfig*.json`, `vitest*.mts` — is done when the gate is green **and** a
**short review** has run: one round of
`sdlc/code-review/code-review-review.md`, and of
`sdlc/unit-tests/unit-tests-review.md` when `tests/unit/` changed, with every
high and medium it finds fixed and every low deferred as debt.
**The long update loops** — `code-review-update.md` and
`unit-tests-update.md`, up to three rounds — are **deferred to a time
convenient for the system owner** (the owner, 2026-11-06: *"defer the long code
reviews to whenever it is convenient for the system owner. Short code review
skill reviews are fine to start with."*); they are not run before a change is
reported done. `npm run reviews:owed` lists each commit whose longs are not
yet run (`D167` in `docs/plans/debt.md`); a run's outcome is recorded in
`sdlc/long-reviews.json`. **Read
[sdlc/README.md](sdlc/README.md) before running or reporting one** — the
commands, convergence, the cap, deferral and the coverage bar. Any other change
gets the one-round review of PRINCIPLES §18 and opens no workflow file.

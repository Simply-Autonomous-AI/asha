---
title: asha Deployments
description: Running the asha daemon on your own machine — by hand, or started by macOS at every boot with asha --install-service — and the deferred Linux, Windows and PC plans.
---

# Deployments

asha runs on your own machine, as a daemon that ends when stopped or at reboot, or one that macOS starts again after both a reboot and a crash.

<div class="facts"><span>verified 2026-09-27</span><span>run on: macOS, Apple Silicon</span><span>state: <code>ASHA_HOME</code></span></div>

> [!SUMMARY]
> - Run `./asha --server`, or just send a message and the CLI starts the daemon.
> - Needs macOS on Apple Silicon, Homebrew and Node, and a built checkout (`npm install && npm run build`).
> - `asha --status` checks, `asha --stop` stops (`./asha` in a checkout); state lives in `~/.simplyautonomous/harness`.
> - A release is `npm run release` at a tagged commit: a tarball of the commit and its build ([release](#release)).
> - `asha --install-service` starts it with the Mac ([persistent server](#persistent)); past decisions are in [history](history.md).

## What exists {#overview}

Local only: no deploy path, no remote hosting ([AGENTS.md](../../AGENTS.md) §2), and everything binds to `127.0.0.1`.

| Deployment | Status | Survives reboot |
|---|---|---|
| Ephemeral, in the foreground: `./asha --server` | <span class="badge built">built</span> | No |
| Ephemeral, started by the CLI in the background | <span class="badge built">built</span> | No |
| [Persistent on macOS](#persistent) (launchd): `asha --install-service` | <span class="badge built">built</span> | Yes, once the disk is unlocked; not yet seen on a real reboot |
| Persistent on Linux (systemd) | <span class="badge planned">planned: persistent-linux</span>, deferred | Not built |
| Persistent on Windows | <span class="badge planned">planned: persistent-windows</span>, deferred | Not built |

## Prerequisites {#prerequisites}

- **macOS on Apple Silicon** (the only platform tested); `llama-server` uses Metal.
- A built checkout: **Node.js `^22.13.0 || ^24.0.0 || >=26.0.0`** (`engines.node` in [package.json](../../package.json), the range both Vitest 5 and ESLint 10 support), **bash** for the [`./asha`](../../asha) launcher, and `npm install && npm run build` once (without `dist/`, `./asha` exits 1 naming that command).
- **Installed on demand**, in a checkout, with `brew install`: `colima`, `docker` (the CLI) and `llama.cpp` (`llama-server`). Each install is bounded to 15 minutes, `colima start` (which also makes asha's own VM, [below](#asha-vm)) to 10.
- **To compile an engine** — for a model whose catalogue entry names one ([Models](../architecture/models.md#engines)): the Xcode Command Line Tools (`xcode-select --install`) and `cmake` 3.23 or later (`brew install cmake`), which asha never installs; asha's Homebrew formula declares `cmake`, so `brew install asha` brings it and compiles nothing. The engine is compiled at the first launch that needs it, on that machine, and kept in `ASHA_HOME/engines/`; a machine none of whose launches needs one never compiles it. *The first compile of `llama-cpp-1.0.0` took 40 to 41 s on the studio (M3 Ultra, `-j 16` of 32 CPUs, three builds, each from an empty engines folder: fetch 5–6 s, configure 4–5 s, build 30–31 s; step 8a of `docs/plans/archive/model-builds.md`, 2026-11-26, its record `evals/probes/model-builds-2026-11-26/`), and the second engine, `llama-cpp-deepseek41-draft`, 33 s once, `engine.built` on 2026-11-28 (record `evals/probes/model-builds-2026-11-27/records/20261128T040154Z-68242/`). The dev Mac's is not yet measured: its three builds failed on its own Xcode toolchain, which cannot link a one-line C program, and are re-run once that is fixed.*
- **Homebrew's Python 3.14** (`python@3.14`, at `/opt/homebrew/bin/python3.14`): a pack's `host` Python environment makes its venv and signed interpreter bundle from it (`HOST_PYTHONS` in [`src/daemon/python/venv.ts`](../../src/daemon/python/venv.ts)), a pack's `container` environment, where one exists, downloads its wheels with it, and the decider's install uses it (`DECIDER_PYTHON` in [`src/daemon/decider/layout.ts`](../../src/daemon/decider/layout.ts)). In a checkout the daemon's first start installs the Image Generation and Video Generation packs, both with a `host` environment on 3.14: `brew install python@3.14` once, or each pack's install fails naming that command. asha's Homebrew formula declares `python@3.14` from 0.2.11, so `brew install simply-autonomous-ai/tap/asha` brings it; the public release ships the Image Generation pack from 0.2.11, its notice shown and agreed at the first launch that uses it, and leaves the Video Generation pack out with the film crew (`tools/oss/manifest.json`; `docs/plans/archive/oss-release.md`), so there the dependency serves the Image Generation pack's install and the decider's, which otherwise installs it itself. *`python@3.14` is a homebrew-core formula, 3.14.10 stable, licence Python-2.0, neither deprecated nor disabled, not keg-only (`brew info python@3.14 --json=v2`, 2026-12-07).*
- **Network on first use** for models from Hugging Face; the chat model `qwen3-8b-q4_k_m` is 5,027,783,488 bytes ([catalogue/qwen3-8b-q4_k_m.json](../../catalogue/qwen3-8b-q4_k_m.json)). The pattern demos' sub-agents in 18 teams name `pico-v2-q8_0`, 9,028,871,552 bytes ([catalogue/pico-v2-q8_0.json](../../catalogue/pico-v2-q8_0.json)), downloaded the first time such a demo runs. A daemon running one of the 13 whose routers name `qwen3-8b-q4_k_m` serves both models until it stops, about 24.6 GiB resident together at their largest in its recorded runs; P3, P12, P25, P15 and P17 have no router and load `pico-v2-q8_0` alone (since 2026-10-10, `docs/plans/archive/demo-model-pico.md`).

> [!WARNING] Homebrew must already be installed
> The harness never installs it. When a tool is needed, the daemon fails with `PrerequisiteMissing` and points to https\://brew.sh (`ensureHostTool` in [`src/daemon/host-tools/index.ts`](../../src/daemon/host-tools/index.ts)).

TODO: minimum RAM, disk and macOS version are not measured or recorded.

**Disk in colima's VM.** Each build of an agent, harness, module or plugin image is a new tag, and every daemon start removes asha's versions that are not the newest of their image, are older than 24 hours, are used by no container and are no installed pack's current environment image — at most 50 per start, never another project's image, never Docker's build cache or dangling layers ([the image prune](../architecture/recipes.md#prune); since 2026-10-03, `docs/plans/archive/debt-paydown-2.md`). Its record is `image.pruned` in the daemon's log; `docker --context colima-asha image ls 'asha-*'` lists the versions kept in asha's own VM ([below](#asha-vm)), whose disk is 100 GiB, shared by its images, its build cache and the channels' file spaces.

## asha's own colima VM {#asha-vm}

asha runs every container it starts — agents, modules, command plugins, pack environments and the egress proxy — in a colima profile of its own, `asha`, and never in colima's `default`, which mounts your home folder read-write ([how it is made, checked and sized](../architecture/index.md#asha-vm); since 2026-11-26, `docs/plans/archive/asha-vm.md`). A container escape reaches no file of yours.

- **Made by the first start.** Nothing to run: the daemon's first start on a machine creates it, with no mount of your machine and without changing your current Docker context or `~/.ssh/config` (its own context is `colima-asha`; hand-run commands name it, `docker --context colima-asha ps`). On every machine today it is **4 CPUs, 9 GiB of memory and a 100 GiB disk**, the floors of the sizing record, which measured under 1 GiB of memory and 30 GiB of disk in use; a machine under 13 GiB of memory (9 for the VM, 4 for the system) is refused, naming the 9. A cold create took 21.3 s on the studio and 28.4 s on the dev Mac (2026-11-26). TODO: the minimum RAM and disk of a whole machine are still not measured.
- **What it costs.** 9 GiB of the machine's memory while it runs, which the launch's memory rule counts beside the models and beside every other colima VM running ([the rule](../architecture/modules.md#packs)). asha never stops, resizes or deletes it; `colima stop --profile asha` and `colima delete --profile asha` are yours to run, and the next start starts or makes it again.
- **Other sizes.** A VM that exists is left at its sizes and the daemon logs `vm.size_differs` once per start. To get the rule's sizes again, delete it (`colima delete --profile asha`: its images and volumes go with it, and the next start builds them again); to choose others, run `asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>` before the first start ([the CLI](../cli/index.md#create-vm)).
- **Warm it, once.** A new VM holds no image, so the first build there pulls the four pinned bases and a pack environment downloads its packages. To pull the bases first, from a checkout, with the network: `node --experimental-transform-types --disable-warning=ExperimentalWarning --import ./tools/demos/register.mjs tools/vm/warm.mts` (14 s on the studio, 16 s on the dev Mac, 2026-11-26; each pull bounded at 10 minutes, exit non-zero naming the first that fails). No gate step runs it.
- **asha's old images in the shared VM.** Before 2026-11-26 asha ran in `default`. At each home's next daemon start, asha removes that home's own rules, containers, volumes and networks there, once, and only when `default` is already running (it never starts it); it removes no image. They are yours to remove, in your VM, if you want the disk back: `docker --context colima image ls --filter 'reference=asha-*' --format '{{.Repository}}:{{.Tag}}' | xargs docker --context colima image rm` (an image a container still uses is refused, never forced). asha builds what it needs in its own VM, from the tree.
- **Gate.** The whole gate (`npm run -s check:quiet`) ran green on the studio with every suite in this VM, 2h10m04s, 2026-11-27 (A23 of the plan, `evals/probes/asha-vm-step8-2026-11-26/gate-attempt-4/`); debt D85 is paid. The shared VM's 11 `asha.home` containers from before 2026-11-26 were the same before and after the run.

## Ephemeral server <span class="badge built">built</span> {#ephemeral}

One daemon per harness home, on an ephemeral port on `127.0.0.1`, until SIGINT, SIGTERM or SIGHUP; nothing restarts it.

![From [src/cli/commands.ts](../../src/cli/commands.ts) (`server`, `startServer`, `stop`) and [src/daemon/compose.ts](../../src/daemon/compose.ts) (`startDaemon`).](ephemeral-lifecycle.svg)

**In the foreground:**

```
./asha --server
```

It prints `asha <version> serving on 127.0.0.1:<port> (pid <pid>); home <home>` on stdout and every log record as a JSON line on stderr. Ctrl-C (SIGINT) stops it, as does closing its terminal (SIGHUP); a second Ctrl-C during the stop is logged and ignored. A second daemon on that home fails with `LockHeld`.

**Started by the CLI:** a message (or a message of an `--interactive` session), `/watch on`, `--launch` or `--watch` that finds no daemon spawns a detached `asha --server`, prints `› started the asha daemon (pid N); log: …/logs/server.log` with `--verbose`, and waits up to 20 s for it. Racing CLIs share the winner's daemon.

> [!DECISION]
> The one deliberate automatic behaviour (AGENTS.md §3), announced on stderr only with `--verbose` (the owner's answer of 2026-09-27, record `auto-start-announcement`; *changed 2026-09-28: this said "unless `--quiet` is given", and before 2026-09-27 "always"*).

**Check and stop:**

```
./asha --status   # running: pid, port, version, build, started; then each agent
./asha --stop     # SIGTERM; prints "stopped (pid N)", or exits 1 if still alive after 2,250 s
```

The 2,250 s bound is `timing.serverStopMs` in [`src/cli/process-context.ts`](../../src/cli/process-context.ts) (in `src/cli/main.ts` until 2026-11-05): 45 s until the stop-time fix `c088357` (2026-09-27), which raised an agent's stop grace to 70 s, and 90 s until `docs/plans/archive/film-crew.md` decision 86 (2026-11-18) raised it to 2,230 s with the model-call bound; this page's line was updated in `c766499`, whose message names only the before-login line.

After a rebuild the CLI warns that the daemon's build differs; `./asha --stop` picks up the new one. asha's colima VM (the profile `asha`, [below](#asha-vm)) is never stopped.

## Releases {#release}

A release is a tarball of one tagged commit plus its build. It is installed from the public Homebrew tap `Simply-Autonomous-AI/homebrew-tap`, whose formula pins the release's tarball, its GitHub Release asset, by sha256:

```sh
brew install simply-autonomous-ai/tap/asha
```

That tap is the owner's answer `console-public-tap-release` (a), 2026-11-27 (9:47 PM Central), which supersedes `oss-distribution` (a) of 2026-10-03 (no tap) and `homebrew-tap` (a) of 2026-09-27 (a local tap only); `docs/plans/archive/oss-release.md` R31 as amended that day. Homebrew maps the name to `github.com/simply-autonomous-ai/homebrew-tap`, which is the organization's own repository, so the command can fetch no one else's formula (debt D12), and `tests/unit/tap-commands.test.ts` fails on any other tap command in a shipped page. *Until the first release with the tap is published, that repository does not exist and the command fails; the plan's Status table records when it is.* There is no npm package. The other ways in are a built checkout ([prerequisites](#prerequisites)) and a release's tarball and its sha256. Plan and evidence for the maintainers' local tap: `docs/plans/archive/brew-install.md`.

**Homebrew's tap trust needs no extra step.** Homebrew 6.0.0 and later (2026-06-11) load a formula of a non-official tap only once it is trusted. Installing by the full name, as above, adds the tap and trusts that one formula (`Trusted formula simply-autonomous-ai/tap/asha`), and `brew update` fetches the tap whether trusted or not, so the update's `brew upgrade asha` then loads it. A tap whose formula is not trusted (added by hand, untrusted since, or installed by a Homebrew before 5.1.15) is refused (`Refusing to load formula simply-autonomous-ai/tap/asha from untrusted tap simply-autonomous-ai/tap`); the install command above, or `brew trust --formula simply-autonomous-ai/tap/asha`, ends that. No page gives a trust command as a step, since Homebrew before 5.1.15 (2026-06-03) has none and would fail on it. *Source, 2026-12-07: [Tap Trust](https://docs.brew.sh/Tap-Trust) ("Installing a fully qualified formula or cask name trusts only that item") and `cmd/install.rb`, `cmd/upgrade.rb`, `cmd/update.sh` and `trust.rb` of Homebrew 7.0.20; run that day with the tap removed and nothing trusted, `brew install --dry-run simply-autonomous-ai/tap/asha` added the tap, trusted the formula and listed asha 0.2.10. The upgrade by short name is read from the source, not run.*

**Before the cut, by hand** (no check of the release asserts it): the website's Prod must already read every frame this release sends. In the website's repository, `git merge-base --is-ancestor 8536502 "$(curl -s --max-time 10 https://simplyautonomous.ai/version.txt)"` must succeed, since this tree's `app_job` carries `end` and Prod's reader before web `8536502` refuses it; while it fails, do not cut (`docs/plans/archive/console-live-fields.md` R9, A8). The same holds for `ch_list`'s `entry` (the plan `team-default-recipient` R9): `git merge-base --is-ancestor 1839685 "$(curl -s --max-time 10 https://simplyautonomous.ai/version.txt)"` must succeed too, and a server run from this tree against a stage is updated only after that stage's website serves a commit containing web `1839685`, since the reader before it refuses the whole list.

**Before the tag, record each image's API** (`docs/plans/chat.md` R27). An image with an API, one whose `images/<name>/src/api.ts` exports `api`, is released only with its document recorded as the one a later release holds it to: `npm run api:check -- --record` makes the gate's API check first ([the gate](../quality/index.md#gate)), and when it passes for every image copies each `images/<name>/openapi.json` to `images/<name>/openapi.released.json`, saying what it wrote. Commit what it writes, then tag that commit. It writes nothing for any image when one fails: a document that breaks the recorded one without a higher major in `info.version`, or an `openapi.json` that is not the document the code builds (`npm run api:check -- --write` writes that one first). The release cannot do this itself, since it writes only to the untracked `build/release/`, never into the tagged commit, and a published release is cut in a clone of the export. Until an image has an API there is nothing to record, and this step finds none.

**1. Cut the release** on a clean `main` whose gate is green, with `package.json`'s `version` set:

```
git tag -a v0.1.1 -m "asha 0.1.1"
npm run --silent release
```

`npm run release` ([`tools/release/pack.mts`](../../tools/release/pack.mts)) refuses, writing nothing, first when Homebrew trusts the local tap by name, or its trust cannot be read, then when the tree is dirty, when `HEAD` is not the commit tagged `v<version>`, while `decisions/queue.json` holds an owner decision answered and not applied — it names each, to be applied and marked applied first ([decision workflow](../project/workflows.md#decisions); [`tools/release/decisions.mts`](../../tools/release/decisions.mts), added 2026-10-23 because v0.2.7 shipped with one), when a shipped pack carries a notice the licence agreement cannot show — one its module parser refuses, or any while the tree leaves out the agreement, `src/daemon/licences/index.ts` ([`tools/oss/notices.mts`](../../tools/oss/notices.mts); until 0.2.11 any notice) — when an image with an API has no `openapi.released.json` committed or one that is not its `openapi.json` at `HEAD`, as data, or has a document committed and no `src/api.ts` (an API deleted by accident: restore it, or delete the documents on purpose) — it names each image and what to do, and `npm run api:check -- --record` where that is the remedy, as the step above says; the test-only `images/suite-*` are left out, as everywhere in a release ([`tools/release/api-records.mts`](../../tools/release/api-records.mts), `docs/plans/chat.md` R27, R28) — when an image that ships, the tree's or a shipped pack's, includes (its `image.json`'s `includes`) an image the release leaves out, a test-only `images/suite-*` or a held-back one, whose compiled folder the tarball would not hold: it names the image and the entry, and the check reads the shipped manifests from `HEAD` with the same exclusions, after the API documents and before the engines ([`tools/release/image-includes.mts`](../../tools/release/image-includes.mts), [recipes](../architecture/recipes.md#image)) — when an engine in `engines/` does not verify against upstream as it is now, or the network does not answer for it (`tools/engines/verify.mts`, run for each engine by `checkEnginesVerified` and `engineVerifier` in `checks.mts`, bounded at 600 s, the release's one step that reaches the network, so `oss:check`'s release step needs github.com and its API too; `docs/plans/archive/model-builds.md` R5), or when `build/release/v<version>/` already exists. Otherwise it builds, bounded at 600 s as a whole (`runGroupBounded` in `checks.mts`: `npm run build` runs in a process group of its own, and at the bound npm and every process its script started are killed, never npm alone); stages the tracked entries from `git archive HEAD` (so no ignored file among them ships) less the agent suite's fixtures, `teams/suite-*`, the test-only `images/suite-*` and `recipes/suite-*`, and the 3d-modeler demo suite's pack `modules/suite_*` (`NOT_SHIPPED` in `pack.mts`), the fresh `dist/` less `dist/images/suite-*` (the build compiles every image), and refuses a finished tarball that still holds any of those paths (a `suite-` one, or `modules/suite_`), an entry outside `ENTRIES`, a `playwright` package, or not the whole portal (`tarballProblem` in [`tools/release/checks.mts`](../../tools/release/checks.mts), guarded by [`tests/unit/release-checks.test.ts`](../../tests/unit/release-checks.test.ts)), and the agent packages' runtime files from the build's `dist/agent-packages/`, never from the checkout's `node_modules/`: since 2026-10-03 (`docs/plans/archive/debt-paydown.md` R10, R11) `npm run build` itself ends with a clean `npm ci --omit=dev --ignore-scripts --offline --no-audit --no-fund --loglevel=error --no-dry-run` of `package.json` and `package-lock.json` ([`tools/agent-packages/build.mts`](../../tools/agent-packages/build.mts)), and the release runs none of its own (from `d231ad0`, 2026-09-27, the release ran that install in its run directory; until then a stray or edited file inside a locked package's folder shipped, although this line said "so no ignored file ships"). The build, and with it the release, fails when the npm cache does not hold an intact copy of a locked package (npm checks each against the lockfile's `integrity`): `build: the npm cache does not hold an intact copy of <url>, which package-lock.json locks; run npm ci in the checkout, then retry`. The last two flags override the `npm_config_loglevel` and `npm_config_dry_run` that `npm run --silent build` and `npm run release --dry-run` pass to every npm a script starts, which would otherwise hide the cache miss or install nothing or the lockfile marks an agent package dev; writes the tarball and the formula into a run directory; and promotes that to `build/release/v<version>/`. It prints five lines: `version`, `commit`, `sha256`, `url` (the local formula's `file://` url) and `public-url` (the GitHub Release asset, `https://github.com/Simply-Autonomous-AI/asha/releases/download/v<version>/asha-<version>.tar.gz`). Push the tag: `git push origin v<version>`.

**The local tap's trust** is checked before anything else (`checkTapTrust` and `tapTrustRefusal` in [`tools/release/checks.mts`](../../tools/release/checks.mts); `docs/plans/archive/debt-paydown-2.md` R9). The release reads `brew trust --json=v1`, bounded at 30 s, with no auto-update, analytics or hints, and refuses when `brew` is not on `PATH`, exits non-zero, does not answer in time, or prints anything but `{"taps":[…],"formulae":[…],"casks":[…],"commands":[…]}`, or when it trusts `simplyautonomous/tap`, or a formula in it, by name: a same-name tap cloned from GitHub would be trusted too (debt D12). Its message prints the fix, which trusts the tap by its folder instead (the owner's record `debt-tap-trust-folder` (a); `docs/plans/archive/brew-install.md` R7):

```sh
HOMEBREW_NO_AUTO_UPDATE=1 brew untrust --tap simplyautonomous/tap        # and --formula for each formula trusted by name
git -C "$(brew --repository simplyautonomous/tap)" remote add origin "$(brew --repository simplyautonomous/tap)"   # once, when the tap has no remote yet
HOMEBREW_NO_AUTO_UPDATE=1 brew trust --tap simplyautonomous/tap
```

With the tap's only remote its own folder, `brew trust --json=v1` lists that folder, not the name, and the release goes on.

**What a release holds** (`ENTRIES` in [`tools/release/checks.mts`](../../tools/release/checks.mts)): one folder, `asha-<version>/`, with `LICENSE`, `README.md`, `THIRD_PARTY_LICENSES.md`, `asha`, `catalogue/`, `decider/`, the fresh `dist/` less the test-only images, `evals/` holding only what a shipped ladder's load reads (each ladder with a passed rung: every file of its eval but `results/`, the records its rungs cite and their check records, and `evals/README.md`; [`tools/release/ladder-evals.mts`](../../tools/release/ladder-evals.mts), `docs/plans/chat.md` R269, so that an installation checks a rung as the repository does), `harness-images/`, `images/` less `images/suite-*`, `ladders/` (the model ladders, docs/plans/archive/model-ladder.md R1), `modules/` less `modules/suite_*`, the agent packages' runtime files in `node_modules/` (never `playwright`), `package.json`, `package-lock.json`, `portal/`, `recipes/` less `recipes/suite-*` and `teams/` less `teams/suite-*`; and from all of them, what is held back until it works. **What is held back** is one list, `HELD_BACK` in [`tools/release/held-back.mts`](../../tools/release/held-back.mts), empty since Chat's release task (`docs/plans/chat.md` T28) took Chat's entries out: folders (an entry ending in `/`), files and patterns (an entry with a `*`, read as git reads a `:(glob)` pathspec), and an exception (an entry starting `!`) that keeps a path in. A feature that is not finished has its image, its modules, its docs page and its tests there, and it is not built into a release, offered or started by anything a person runs. Everything that ships reads the one list: the release leaves each entry out of the archive, of the listings its checks read (so that a held pack's notice and a held image's missing record refuse nothing) and of the copied `dist/`, and refuses a finished tarball that holds one; the public export classes each `exclude` ([`tools/oss/manifest.mts`](../../tools/oss/manifest.mts)); and `npm run api:check -- --record` checks a held image's document and records none. The list may name a folder that does not exist yet. Emptying the list is how the feature is released. `npm run release` also writes two Homebrew formulas from one template: `asha.rb`, for the maintainers' local tap, its url the tarball on disk (`docs/plans/archive/brew-install.md`, its section on the local tap's procedure), and `tap/Formula/asha.rb`, the public tap's, its url the GitHub Release asset and its sha256 the same tarball's ([`tools/release/formula.mts`](../../tools/release/formula.mts), since 2026-11-27). Each formula installs every one of those entries into the keg's `libexec/` ([`tools/release/asha.rb.in`](../../tools/release/asha.rb.in); a test in [`tests/unit/release.test.ts`](../../tests/unit/release.test.ts) compares its install lines with `ENTRIES`; until 2026-10-23 it left `decider/`, `README.md` and `THIRD_PARTY_LICENSES.md` out, the cleanup review's R2-SEM-038). Each release's run logs are internal records (`tools/release/evidence/`).

## Publishing {#publish}

asha 0.2.0 was published on 2026-10-18 with gates G1–G3 waived in part by the owner, each row saying what stands in its place (`docs/plans/archive/oss-release.md`). The same day the repository moved to the owner's organization, `Simply-Autonomous-AI/asha`; GitHub redirects every link to its first address, `SimplyAutonomous-AI/asha`, web and git alike, for as long as no repository or fork named `asha` is made again under the `SimplyAutonomous-AI` account. asha is published only by these manual commands, and only once the release plan's Status table (`docs/plans/archive/oss-release.md`, internal) records the three owner-side gates — `gate G1`, the company filed and the code assigned to it; `gate G2`, the GitHub organization (the owner's is `Simply-Autonomous-AI`, created 2026-10-18) and the name-holding `simplyautonomous`; `gate G3`, the Terms of Service, the Privacy Policy and the contributor licence agreement reviewed — each dated, with its evidence (R33). Each outward step below waits for the owner's explicit consent to that step, given in conversation and recorded in that table with its date; the export repository's pre-push hook refuses a push until a `publish consent` row dated that day names the version (R35).

**Before it, that day,** in this repository at the commit to publish, clean:

```sh
ASHA_OSS_MARKERS=<the owner's markers file> npm run oss:check -- <commit>
```

No owner decision may be answered and not applied: `jq -r '.decisions[] | select(.status=="answered") | .id' decisions/queue.json` prints nothing. `npm run release` refuses one here, but the export leaves `decisions/` out, so the release `oss:check` runs in its clone cannot see the queue: this repository's is the one that counts. Every step must pass: the export, the marker scan, gitleaks over the export's history and tree, the size check, then a clone with nothing beside it — `npm ci`, every other npm step CI runs (the linters, the formatter, the typecheck, the secret scan), the build, the unit and integration tests (which CI does not run: they depend on the machine, so this clone, on the studio, and the full gate are where they are proven before a publish; the owner, 2026-11-29), the release and its tarball, each with `CI=true` as on GitHub's runners (typescript-eslint, for one, reads it). The run's folder, printed at the end, holds `run.log`, every step's output and exit status. Then check that `LICENSE`'s first `Required Notice:` line, the README's licence section and `package.json`'s `author` name the company as G1 filed it, that `package.json`'s `repository`, `homepage` and `bugs` name G2's organization, and re-read the plan's external facts; a mismatch is fixed here, committed, and checked again.

**Chat's flows on Beta and on Prod, with this release's tarball** (`docs/plans/chat.md` R39, by hand, R71). A release is not published unless the website's stage suite has run Chat's flows against a server of the exact tarball `npm run release` made, on Beta and then on Prod, in the website's repository: `npm run e2e:stage -- beta candidate=<tarball>`, then `npm run e2e:stage -- prod candidate=<tarball>` (a few cents each; the browser is in asha's VM). Each must exit 0 with Chat's flows listed as passed in its record. They go by the relay: the direct path's flow is not in the suite, and Prod's `directEnabled` is off until its own push. The two runs' record ids and the date go into the release notes, the text of `gh release create`.

**The first release:**

```sh
npm run oss:export -- <commit> ../asha-public          # a new repository: one commit, tagged v<version>, no remote
cd ../asha-public
gh repo create Simply-Autonomous-AI/asha --public --source . --remote origin   # consent: creating the repository
git push origin main v<version>                         # consent: the push (the hook checks it)
gh release create v<version> <the tarball and its sha256 from oss:check's run> --title "asha <version>"   # consent: the release
```

**A later release** is one commit more on the published history, never a force-push: clone the published repository, then `npm run oss:export -- <commit> <the clone> [--co-author "Name <email>"]…` — each outside contributor named must be in the signers file `ASHA_CLA_SIGNERS` names (R39) — and push and release as above.

**The public tap,** after the Release whose asset is the tarball `oss:check`'s run built: that same run's `tap/Formula/asha.rb` pins it, and is the one to publish (a release cut elsewhere has another sha256). The first time, the tap repository is created (the owner's consent, `console-public-tap-release` (a), 2026-11-27); each later release is one more commit on its `main`, never a force-push:

```sh
gh repo create Simply-Autonomous-AI/homebrew-tap --public --description "Homebrew tap for asha"   # the first time only
git clone https://github.com/Simply-Autonomous-AI/homebrew-tap ../homebrew-tap
cp <oss:check's run>/clone/asha/build/release/v<version>/tap/Formula/asha.rb ../homebrew-tap/Formula/asha.rb
git -C ../homebrew-tap add Formula/asha.rb && git -C ../homebrew-tap commit -m "asha <version>" && git -C ../homebrew-tap push origin main
```

Then check it from the public tap: first the install command above on a Mac or a throwaway prefix that does not hold the maintainers' local tap (with `--dry-run` where asha must not be installed; either trusts the formula, [above](#release)), then `brew audit --strict simply-autonomous-ai/tap/asha`, which Homebrew refuses until the formula is trusted, and `brew style` over the formula.

**After it,** check the published repository against reality (R34): its `main` tree is the export's (`git ls-remote origin main`), the CI run of that push to `main` is green (the checks that do not depend on the machine: the linters, the formatter, the typecheck and the secret scan; the tag, at the same commit, starts no run of its own since 2026-12-30), and a `git clone` from GitHub followed by the README's quickstart prints `Hello World.`.

**Then give the release its row in the website's stage suite:** in the website's repository, one row for `<version>` in the version table, `tests/e2e/stage/support/versions.ts`, read from the published tarball: the flows that release cannot offer, or none. The suite refuses to run against a release the table does not list ("harness release `<version>` is not in the version table"), so without it the newest release cannot be tested on Beta or Prod. 0.2.12's row is web `a78a636` (2026-12-11). The release that first carries Chat also makes true, in that row, the `absent` reasons of the Chat and application-API flows (S22 to S25), which name the releases before it (`docs/plans/chat.md`, Part 2's T25); a release candidate, named by its tarball (`candidate=`, above), runs every flow and needs no row.

## The opt-in live-vendor check {#live-modules}

`npm run live:modules` ([`tests/live/modules.test.ts`](../../tests/live/modules.test.ts), [`liveCheck`](../../src/daemon/modules/live.ts)) checks one installed [module](../architecture/modules.md) against its real vendor, outside the gate: it is the only thing in this repository that calls a vendor, and it spends. Name the module, and for a tool module the call:

```
ASHA_LIVE_MODULE=bedrock npm run live:modules
ASHA_LIVE_MODULE=tavily ASHA_LIVE_TOOL=search ASHA_LIVE_ARGS='{"query":"asha"}' npm run live:modules
ASHA_LIVE_MODULE=tavily ASHA_LIVE_TOOL=extract ASHA_LIVE_ARGS='{"urls":["https://example.com/"]}' npm run live:modules
```

It runs in the home `ASHA_HOME` names, holding its `daemon.lock`, so no daemon may run meanwhile. It refuses, before anything reaches the network, a module whose manifest carries no owner's approval of its cost (`cost.approved`), and a command plugin (not yet supported, D52). Then, through the module's own container and the egress proxy, as a launch uses them: for a model provider, each chat model's lifecycle state first — anything but `ACTIVE` refused before any chat — then one chat requiring a tool call, recording whether the vendor honoured the forced tool choice and reported its usage; for a tool module, the named call. It removes what it made (the reclaim) and writes its record, with the commit and whether the tree was dirty, to `evals/probes/extension-modules-live-<date>/<module>-<time>.json`. Run on 2026-10-02 in its refusal paths only (no module named; a metered module with no approval, refused with no network call); no vendor has been called: the keys are the owner's to enter, and the Bedrock credential is created only with the owner's consent.

## Where state and logs live {#state}

Everything is under `ASHA_HOME` (default `~/.simplyautonomous/harness`; set it to run a separate daemon). `ASHA_MODELS_DIR` moves the model cache. Paths come from `harnessPaths` in [`src/shared/paths.ts`](../../src/shared/paths.ts). A home that does not exist is created with mode `0700` by the daemon or the CLI (`ensureHome`); an existing one keeps its mode, so an older home stays `0755` unless you `chmod 700` it. Each home's agent containers run on their own Docker network, `asha-<homeId>` ([reaching the host](../architecture/index.md#host-inference)).

| Path under ASHA_HOME | What |
|---|---|
| `daemon.lock` | The pid lock: one daemon per home |
| `daemon.json` | `{pid, port, credential}` of the running daemon, mode `0600`, removed on a clean stop. The credential is the control API's ([the two APIs](../architecture/index.md#apis)) |
| `model-server.key` | The key every `llama-server` of this daemon requires, mode `0600`, removed on a clean stop |
| `users.json` | Highest user number per channel, so IDs are never reused |
| `logs/daemon.jsonl` | Every daemon log record, as JSON lines |
| `logs/server.log` | Output of a daemon the CLI or launchd started |
| `logs/model-server-<id>.log` | `llama-server` output |
| `logs/agents/<container>.log` | An agent container's output; the daemon log's `agent.connected` names its handle |
| `models/sha256-<digest>/` | Verified model cache |
| `staging/` | Per-build docker contexts |
| `service-starts`, `service-gave-up` | Under [the service](#persistent) only: the times of its last starts, and the mark of a crash loop it ended |

Every failure the daemon saw ([more on logs](../architecture/index.md#logs)):

```
jq -c 'select(.level=="error")' ~/.simplyautonomous/harness/logs/daemon.jsonl
```

## Persistent server {#persistent}

**Optional, on macOS** (`docs/plans/archive/persistent-macos.md`; built 2026-12-11). `asha --install-service` has macOS start the server whenever the Mac starts, with no one logged in, and again if it crashes. The commands, their output and the crash-loop bound: [the CLI](../cli/index.md#service).

```
asha --install-service     # turn on, once; asks for an administrator password
asha --restart             # after brew upgrade asha
asha --uninstall-service   # turn off; run it before brew uninstall asha
```

- **What it installs:** one launchd job in macOS's system domain, `/Library/LaunchDaemons/ai.simplyautonomous.asha.<id>.plist`, owned by root, that runs `asha --server` as you. `<id>` is the home's own, so each home has its own job. Two commands show it: `asha --status`, and `launchctl print system/ai.simplyautonomous.asha.<id>`.
- **With FileVault on**, nothing can run until the disk is unlocked: the server starts as soon as someone types the password at the screen. On macOS 26 and later, with Remote Login on, the password can also be given over SSH (`man apple_ssh_and_filevault`). After a power cut the Mac must itself be set to start up again (System Settings, Energy).
- **The server comes back with no agent online**, as after `asha --start`. The first launch starts asha's VM and the model.
- **An upgrade** keeps the job: it names Homebrew's `bin/asha`, which every version re-points. The running server stays on the old version until `asha --restart` or a reboot, and `asha --status` says so.
- **Lima 2.3.0 or later is advised** (`limactl --version`; `brew upgrade lima`): before it, a VM cut off by a shutdown could refuse to start after the reboot ([lima#5087](https://github.com/lima-vm/lima/issues/5087), closed 2026-09-30). The server itself starts all the same.
- **At a shutdown** macOS gives the server 60 s, the most it allows. An idle one needs about a second; an agent's turn that takes longer is cut, as it is without the service.
- **A team that works in Documents, Desktop or Downloads** may be refused there under the service, where macOS cannot ask you for permission, though it works from a terminal.

> [!WARNING] Not yet seen on a real reboot
> A launchd job without administrator rights was started, killed, restarted, upgraded, looped and removed on 2026-12-11 (`docs/plans/archive/persistent-macos.md`, A2). What only a reboot with the administrator's password shows is still to be run: the start at boot itself, and whether an agent launched before anyone logs in gets the GPU, which no Apple document states.

Linux and Windows come later (the owner, 2026-09-27: "Mac OSX only for now - linux and windows later"; decisions/queue.json at `f538cb7`, record `pc-platform`).

| Platform | Plan | Notes |
|---|---|---|
| Linux (systemd) | <span class="badge planned">planned: persistent-linux</span> | Deferred; needs the PC adapters. |
| Windows | <span class="badge planned">planned: persistent-windows</span> | Deferred; bash, Homebrew and colima are not native. |

TODO: the Linux and Windows deployments, once their plans are done; record the working service definition and commands here with the date verified.

## Platform notes {#platforms}

| Concern | macOS (built) |
|---|---|
| Container runtime | colima + docker CLI (`ColimaRuntime` in [src/daemon/container-runtime/index.ts](../../src/daemon/container-runtime/index.ts)) |
| Model server | `llama-server` from `brew install llama.cpp`, Metal, on the host (`LlamaCppServer` in [src/daemon/model-server/index.ts](../../src/daemon/model-server/index.ts)) |
| Why models run on the host | colima's Linux VM has no Metal GPU |

**PC path** <span class="badge planned">planned: pc-cuda</span>, deferred: a CUDA build of llama.cpp with Docker Engine (record `docker-runtime`, 2026-09-27). See [AGENTS.md](../../AGENTS.md) §3, [Architecture](../architecture/index.md) and [Models](../architecture/models.md).

Sources: [src/cli/main.ts](../../src/cli/main.ts), [src/cli/process-context.ts](../../src/cli/process-context.ts), [src/cli/commands.ts](../../src/cli/commands.ts), [src/daemon/compose.ts](../../src/daemon/compose.ts), [src/shared/paths.ts](../../src/shared/paths.ts).

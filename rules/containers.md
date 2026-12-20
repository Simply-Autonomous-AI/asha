# Agent images, endpoints, recipes and docker

The detail behind [AGENTS.md](../AGENTS.md) §3 (images, endpoints, recipes,
colima) and §2 (§11).

- **Agent images are rebuilt from the tree under test.** Each image carries a
  `asha.source` label: a digest of every file that went into it, and is tagged
  by it, `asha-image-<name>:<digest hex>`. A changed tree is a new tag and a
  build, never a reuse; an existing tag is never replaced (debt D23: replacing
  one let containerd delete a snapshot mid-build). Anything that runs an agent
  image names the exact tag the agent ran (`agent.starting` `tag`, or
  `docker inspect` of its container), never a bare `asha-image-<name>`.
- **Agents never reach a model server directly.** Every model call goes through
  the harness (`/agent/v1/model/chat`, or its OpenAI-compatible form
  `/agent/v1/chat/completions`), authenticated by the run's token. This
  is the seam where routing, limits, logging and — later — the channel live.
  It is enforced, not only a convention: every `llama-server` requires a key
  only the daemon holds, and an agent container can reach no host port but
  the daemon's (docs/architecture/index.html#host-inference).
- **Nothing guesses an endpoint or an environment.** A missing `ASHA_URL`,
  `ASHA_AGENT_TOKEN` or docker socket fails loudly (§9). The
  one deliberate automatic behaviour — the CLI starting a daemon when none
  answers — is the owner's product decision, announced on stderr only with
  `--verbose` (the owner's answer of 2026-09-27, record `auto-start-announcement`;
  corrected 2026-09-28: this said "unless `--quiet` is given", and before
  2026-09-27 "every time"; `--quiet` is gone, since asha is quiet by default).
- **A recipe is the whole agent.** It names exactly one image, and
  one model or one model ladder (docs/plans/archive/model-ladder.md R13), and its bounds. The command line never names an image.
- **Every `docker` command an agent runs by hand** — a probe, a cleanup, an
  inspection — names asha's own VM explicitly (`docker --context colima-asha …`,
  or `DOCKER_HOST=$(colima status --profile asha --json | jq -r .docker_socket) docker …`),
  and never changes the CLI's current context. That VM is asha's and mounts no
  folder of this machine; the `default` profile and every other are someone
  else's: never run a command against them. Touch only what you created and
  labelled, and never stop colima, asha's VM included, but by `asha --resize-vm` itself (asha-vm R19,
  the owner's answer to `coding-team-asha-vm-resize`, option (a), 2026-11-28: "asha may resize its own VM, by a new
  command") *(2026-10-01: an agent's
  leftover probe work started Docker Desktop's helper, the owner's Mac's current
  context, so a bare `docker …` is never run; 2026-11-26, docs/plans/archive/asha-vm.md
  R13: asha's own VM replaced colima's shared one)*.
- **One recorded exception, for exactly these two commands and no others**
  *(the owner, 2026-11-27 7:48 AM Central, decision record
  `asha-vm-rule-conflict-vm-delete-default-read`, option (a); the commands had
  been run on the studio on the night of 2026-11-26 to 27 before it was
  written, and the record makes them right after the fact)*. docs/plans/archive/asha-vm.md's criteria
  need two commands the bullet above forbids, and an agent may run them to run
  those criteria's checks, and for nothing else: (1)
  `colima delete --profile asha --force`, which deletes asha's own VM, the
  profile `asha`, so that asha's first create can be tested (A5); and (2) the
  read-only listing of the containers asha's homes left in the `default` VM,
  `docker --context colima ps -a --filter label=asha.home` with `--format` or
  `-q`, to show that none was made during a run (A22, A23). Every other command
  against `default` or any other profile stays forbidden, `colima stop` and
  `restart` included, and no other profile is ever deleted.
- **A team pack's install reaches the package registries, and nothing else
  does** (docs/plans/archive/coding-team.md R35–R37; the owner, 2026-11-15: "They
  cannot install anything on the host server"). A TeamPack's manifest may list
  in `hosts` only names from the closed set `PACK_REGISTRY_HOSTS`
  (`src/shared/modules.ts`): `registry.npmjs.org`, `pypi.org`,
  `files.pythonhosted.org`. Only the install's fetch container, holding the
  manifest and lock files and no source, reaches them, on port 443, through the
  egress proxy on the run's own fetch network (`ModuleHost.openFetch`); every
  other connection is refused and logged `egress.refused`. The build container
  that follows has no network, no package manager runs as a host process, and
  what they install stays in the run's two volumes inside asha's VM, removed
  with the team.
- **Errors (§11).** The daemon's logging facade is `src/daemon/log.ts`; every
  failure goes through it. The 3am query is in docs/architecture/index.html#logs.

---
title: Module · coding_team
description: The coding team's pack — a scripted director and six model members on the coding ladder, one shared workspace, R33's allowance, the three package registries for its install, and its members' briefs and review workflows; installed at every daemon start, launchable once a rung of its ladder has passed its eval.
---

# coding_team

The coding team's pack (`docs/plans/archive/coding-team.md`, step 10). Its six model members' `memberTask` (`{callLimit 120, opencodeBoundMs 1,260,000, memoryGiB 2, cpus 3}`) and `messageTimeoutMs` (1,290,000) are the plan's R27 rule over its step 11 sessions on DeepSeek (`evals/probes/coding-team-2026-11-28/records/step11-run4/`), each never below the figures already in the tree (the plan's Answered 66); `tests/unit/coding-team-pack.test.ts` "recipes" checks them. Its manifest is `module.json`, so the daemon installs it at every start like any tree pack; it was held as `module.pending.json` until its ladder, `ladders/coding.json`, was in the tree (the plan's Answered 45), and `tests/unit/tree-packs-load.test.ts` refuses any tree pack whose team does not load. A launch chooses a rung of the `coding` ladder, so the team runs once a rung has passed the eval `evals/coding-team/` (the plan's R30).

> [!SUMMARY]
> - **`team.json`**: entry `director`; one workspace at `/repo`, read-write for the director, tester and coder and read-only for the analyst and the three reviewers; the allowance `{"base": {"posts": 108, …}, "units": {"run": {"posts": 0, …}}}` (R33), no `posts` key.
> - **Seven recipes**, each naming the `coding` ladder and no model, none `chatTimeoutMs` (R27): `director.json`, the scripted image `coding-team-director` with `progressBound` and `messageTimeoutMs` 3,600,000; and six on the member image `coding-team-member`, each with the four file tools and its document with `fullText` false, and no `maxTokens`, so a launch gives each its rung's output figure (the plan's Answered 57, model-ladder R28).
> - **Documents**: the analyst's, tester's and coder's briefs (`briefs/`, the plan's Answered 44) and the code review, unit-tests review and skeptic workflows (`workflows/`, R18).
> - **`checks/demo-repo/`**: the fake project (R28), its ignore file kept as `gitignore`, since a pack's file list refuses a dot name; the fixture's helper writes it as `.gitignore` (Answered 43).
> - **Hosts** (in `module.json`): the three package registries, `registry.npmjs.org`, `pypi.org` and `files.pythonhosted.org` (R35), which only the install's fetch container reaches, through the egress proxy (R36, R37).

Its cost is `local` — every model is served on the host, every command runs in asha's VM — so it states no approval, because none is needed.

## The director {#director}

The director is the folder member, on the scripted image [`images/coding-team-director`](../../images/coding-team-director/). It makes no model call. It is the only member that runs git or a command of record, and the only one that can read `/director`, where its git directory and its record live. Its container runs as uid 0 with every capability dropped but `SETUID`, `SETGID`, `DAC_OVERRIDE` and `CHOWN`, with `no-new-privileges`, `--init`, 1,024 pids, 2 CPUs and 4 GiB. It mounts the channel volume and the workspace volume and nothing else (`ContainerSpec.director` in [`src/daemon/container-runtime/index.ts`](../../src/daemon/container-runtime/index.ts); the plan's R4).

### Its git {#git}

The bundle is cloned into a bare git directory at `/director/git`, root-owned with mode 0700, and checked out into `/repo` with `--work-tree`. There is no `/repo/.git`, so no member has a git directory (R4). Every call carries `--git-dir` and `--work-tree`, coding-agent's hardened `-c` list, `submodule.recurse=false` and its two siblings, and `--ignore-submodules=all` on `status` and `diff`. Only the bundle's fetch allows the file transport. Commits carry the identity `asha coding team <coding-team@asha.invalid>` ([`git.ts`](../../images/coding-team-director/src/git.ts)). Before every git call, and after every session and command, the director looks by `lstat` for any entry named `.git` at any depth and for a gitlink (mode 160000) in the index. A session that leaves one is restored and counted failed. A nested repository's filter would otherwise run as root at the next `status`.

### The commands of record {#commands}

The director runs the repository's `test`, `lint`, `typecheck` and `coverage` commands with the argument lists from the accepted profile, never re-read (R13, R15; [`commands.ts`](../../images/coding-team-director/src/commands.ts)). Each runs:

- as uid 1001, through `/bin/sh -c 'ulimit -u 512; exec "$@"'`, so the director can always spawn its kill;
- with standard input closed, in its own process group, and with no token or daemon address in its environment;
- with one added variable, `ASHA_CHANGED_PATHS`, naming a root-owned read-only file that lists the paths the run changed against the base;
- bounded at the profile's `timeoutMs` (at most 1,800,000 ms), and killed with its group at that bound.

Its exit, duration and at most 1 MiB of output go to `/director/record/` (uid 1001 can neither read nor write it) and to the log as `director.command` ([Architecture](index.md)). After each command the tree is restored to the last commit: `reset --hard`, then `clean -ffd`, then the ignored paths made equal to the install's snapshot, then `chown -R 1001:1001 /repo`. So a command of record changes nothing.

### After a session {#sessions}

After each model member's session, before anything else, the director checks the git rule above. It also checks that the session changed only the paths its step allows (the tester's inside the profile's test folders, the coder's outside them), and that it changed no install input, no `frozen`, `evidence` or `rules` file, and no installed file. A session that fails a check is restored as a command is, logged `director.restored`, and counted failed. Otherwise the director commits the session's changes itself, one commit a session, with the member and the step in the message, logged `director.session` (R14; [`sessions.ts`](../../images/coding-team-director/src/sessions.ts)).

### The review rounds {#rounds}

A run has at most three rounds (R19, R20; [`rounds.ts`](../../images/coding-team-director/src/rounds.ts)). In each round, the director first runs every command of record. It then writes a 32-hex nonce and the round's inputs to `/channel/round-<n>/`, recording each file's sha256: the measurements, the profile, the base's rule files, the diffs, and each review's list of the files the run changed. Then:

- **The two reviews.** The code reviewer and the test reviewer each answer a `findings.json` naming the nonce and the reviewed commit, with one cell for each of its workflow's six gates for every listed file. A malformed answer is re-asked once, and a second makes the round `INCOMPLETE`. A consult whose inputs changed under it is voided (`director.consult_voided`) and re-asked once, and a second void also makes the round `INCOMPLETE`.
- **The skeptic.** It judges each finding `confirmed`, `refuted` or `duplicate`.
- **The fixes.** Confirmed highs and mediums go to the coder or the tester, one file's findings a session, highs first, at most six sessions a round. The test command runs after each session, and a session that leaves it failing is restored and its findings marked `fix-failed`.

A round passes when both reviews are complete and no confirmed high or medium is open. A finding is matched by file and gate, never by line. From round 2, a finding marked `outsideDelta` is listed among the lows, not opened, unless the previous round left one open on the same file, workflow and gate. In a round whose commit is unchanged, every finding is read as `outsideDelta` except a code review's SECURITY or RELIABILITY high. After round 3's fixes, the skeptic checks that round's highs once more, `fixed` or `not fixed`.

**Coverage.** When the profile names a `coverage` command with a format of `lcov`, `cobertura` or `node-test`, each changed source file must meet the repository's own thresholds, or 95 % of lines and 75 % of branches. The whole repository's line coverage must also not fall below the base's. A miss is a high the director adds itself, and it closes at the director's next measurement. A reviewer's own coverage finding is listed, never opened. When the profile names no coverage command, no bar applies (registered as debt D312 in the plans' debt register).

### The result {#result}

The run ends in exactly one line (R17; [`src/shared/coding-team-result.ts`](../../src/shared/coding-team-result.ts)). The director decides it from `/director/record/` alone:

- `accepted: converged`, or `accepted: converged with <N> lows listed`;
- `accepted: capped at round 3 with <M> mediums and <L> lows listed`;
- otherwise `not accepted: …`, for example a command failing at the end, highs open at round 3, an incomplete round, a member's `BLOCKED`, a member failing twice, the coder not making the tests pass in five sessions, or the time or consult budget reached.

Only an accepted result is fast-forwarded onto the user's branch. When the daemon refuses the copy-out, the line is `not accepted: copy-out refused: <reason>` ([CLI](../cli/index.md#folders)).

### Time and consults {#budget}

Each consult is bounded by the members' `messageTimeoutMs`, 1,290,000 ms, and a run by at most 53 consults ([Channel](channel.md#allowance-coding-team)). A run has no clock on the whole (R27, the owner's record `coding-team-production-bounds`, (b)). The director posts a status in the task's conversation as each step starts: `step: copy-in`, `step: consult <member>`, `step: install`, `step: command <key>`, `step: restore` and `step: copy-out`. Its recipe names `progressBound`, so each status restarts the daemon's wait for it ([Channel](channel.md#progress-bound)), and its `messageTimeoutMs`, 3,600,000 ms, bounds only the time between two steps' starts. The longest such gap is about 3,270,000 ms: a command at its 1,800,000 ms limit, its kill confirmations and restore, and the git calls before the next step. A run ends when its work ends or when it is stopped. If the director starts nothing for an hour, the daemon logs `channel.delivery_timeout` and `repo.run_abandoned`, and the run reaches the user as nothing. Each step keeps its own bound. The eval and its tests keep 8 hours on the waiting side (the plan's Answered 70).

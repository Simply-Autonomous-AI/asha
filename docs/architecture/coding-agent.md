---
title: The coding agent
description: How the coding agent works on one git repository of yours — its threat model, its image and vendored files, the folder setting, the host git and its preflight, the bundle in and out, the flagged paths, the fast-forward, what accepts a result, and its records.
---

# The coding agent

The coding agent runs opencode, an open-source coding agent, on a model of the `coding` ladder that asha serves. It works in its own container on a clone of one git repository you name on this machine, and its commits come home only as a checked fast-forward of your branch. This page describes the system as built; its requirements (R1–R26) and their history are in `docs/plans/archive/coding-agent.md`.

<div class="facts"><span>verified 2026-11-28</span><span>code: <a href="../../src/daemon/repo/">src/daemon/repo/</a>, <a href="../../src/agent-sdk/folder-task.ts">src/agent-sdk/folder-task.ts</a>, <a href="../../src/agent-sdk/loop-shim.ts">src/agent-sdk/loop-shim.ts</a>, <a href="../../src/cli/folders.ts">src/cli/folders.ts</a>, <a href="../../images/coding/">images/coding/</a>, <a href="../../recipes/coding.json">recipes/coding.json</a></span></div>

> [!SUMMARY]
> - You give the agent one folder with `asha --set-folder recipe=coding path=<path>` ([CLI](../cli/index.md#folders)). A folder that is not the top of a git work tree is refused as a security violation.
> - Each message is one opencode session in the container, on a clone made from a git bundle of your checked-out branch. The container mounts nothing of your machine and reaches only asha's daemon.
> - The token that reaches the model is held by the SDK process, running as root. opencode and every `git` in the container run as uid 1001, and cannot read it.
> - Every `git` asha runs on your machine uses one hardened invocation. A repository whose own settings could make it run a program is refused before anything else runs.
> - The result is checked in a temporary repository of asha's own. Your branch is fast-forwarded only when opencode exited 0 in time, no flagged path changed and your folder is as it was. Otherwise the commits are kept as a bundle outside your repository, and the reply gives you the command to apply them.

## The threat model {#threat}

**What is not trusted.** Three things: the model, which may write anything; the repository's contents, which may try to steer the model or carry code that another program runs; and the repository's own git settings, which can name programs that git runs (filters, diff drivers, hooks). The design assumes all three are hostile.

**What is protected.** The run's token, your home folder and the rest of the machine, asha's own files (`ASHA_HOME`, the folder asha runs from), the network, and your repository. Nothing you had may be lost.

| Boundary | What holds it | Code |
|---|---|---|
| The container | It mounts only the channel volume. Its egress is the agents' rule, the daemon's port on the host gateway alone (the `ASHA-AGENTS` chain). It runs with `--cap-drop ALL`, then `SETUID`, `SETGID` and `DAC_OVERRIDE` added back, plus `no-new-privileges`, `--init`, `--pids-limit 256`, and the recipe's memory, swap and CPUs. It runs in asha's own VM, which mounts no folder of your machine. | `folderLimits` in [container-runtime/index.ts](../../src/daemon/container-runtime/index.ts) |
| The token | Only the SDK process holds it, as root. Every program of a task runs as uid and gid 1001, with an exact environment that holds no token. No file in the image holds it. | `taskEnvironment`, `TASK_UID` in [folder-task.ts](../../src/agent-sdk/folder-task.ts) |
| The model's reach | opencode reaches a model only through the loop shim on `127.0.0.1:41800`. The shim adds the token and forwards each call to the daemon's chat route. No model server's address is in the container. | [loop-shim.ts](../../src/agent-sdk/loop-shim.ts) |
| Your repository's settings | The host's git runs under one invocation shape. The preflight refuses any `.git/config` key that is on neither the inert list nor the overridden list. | [git.ts](../../src/daemon/repo/git.ts), [preflight.ts](../../src/daemon/repo/preflight.ts) |
| What the model wrote | It never touches your folder directly. It comes back as a bundle, checked in a temporary repository by git's own fsck. Paths that another program runs are flagged. | [copy-out.ts](../../src/daemon/repo/copy-out.ts), [deliver.ts](../../src/daemon/repo/deliver.ts) |

**What is accepted, and not covered:**
- Anything that runs in the container can make the agent's model calls through the shim, up to the task's `callLimit`. It still reaches only that one model.
- The vendored files are pinned by sha256 (and npm's sha512). npm's registry signatures are not verified.
- A result is accepted on opencode's exit alone. No test command runs (see [the acceptance](#acceptance)), so a fast-forwarded commit may still be wrong or unsafe to run. The reply says to review it, and `git reset --keep <base>` undoes it.
- Alpine's mirror keeps only the newest revision of a package. A pinned URL stops answering once Alpine ships a new revision, and a machine without the file in its cache then fails at staging, naming the file (debt D217).

## The image and its vendored files {#image}

[`images/coding/`](../../images/coding/) builds on `node:24-alpine` (since node-24-upgrade's step 6, `dc1084f56`, 2026-12-01), pinned by digest. Its `image.json` says `"folder": true`, declares seven `loopTools` and lists 18 `vendor` records:
- opencode 1.19.4, the musl linux-arm64 npm package, licence MIT;
- the 17 Alpine 3.24 packages that git 2.54.1, ripgrep 15.1.0 and GNU bash 5.3.9 need.

Each record is `{name, version, url, sha256, sha512?, file, licence: {id, source}}`. [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md) names each file with its licence.

**Staging.** `stageVendorFiles` in [src/daemon/images/vendor.ts](../../src/daemon/images/vendor.ts) refuses any architecture but arm64 before it reads a file (`VendorArchitectureRefused`). It then takes each file in turn:
1. from the download cache, `ASHA_HOME/vendor/<sha256>/<file>`;
2. or else downloaded by `fetchDownloader`, which gives up when no byte arrives for 60,000 ms, refuses a body over 256 MiB (`VENDOR_FILE_MAX_BYTES`), and writes to a run-unique temporary name;
3. then checked against its sha256 and, for the npm package, its sha512;
4. then renamed into the cache and copied into the build context's `vendor/`.

A mismatch stops staging before `docker build`, naming the file (`VendorFileRefused`). The staged files are part of the context, so every vendored sha256 enters the image's digest and its tag. The [Dockerfile](../../images/coding/Dockerfile) builds with `--network=none` and installs the packages with `apk add --no-network`, which checks each signature against the base image's keys.

**What the image holds:**
- `/etc/opencode/opencode.json`, root's, mode 0444, which [opencode.json](../../images/coding/opencode.json) holds whole. Autoupdate, sharing, snapshots, LSP and formatters are off, and `asha` is the only provider. Every permission is allowed but `webfetch`, `websearch`, `external_directory`, `question`, `task`, `skill`, `doom_loop` and `lsp`.
- `/home/opencode` and its `.config`, root's at 0555.
- `/work`, owned by uid 1001.
- `/result`, root's at 0700.
- No `USER` line, so the SDK runs as root.

**opencode's configuration** comes per task, in `OPENCODE_CONFIG_CONTENT` (`opencodeConfigContent` in [folder-task.ts](../../src/agent-sdk/folder-task.ts)):
- the provider `asha` at the shim, with a placeholder API key;
- `timeout` `false`, with `headerTimeout` and `chunkTimeout` set to the welcome's `firstChunkBoundMs` and `idleBoundMs`, each plus `LOOP_SILENCE_MARGIN_MS` (5,000);
- the one model, its id read from `GET /agent/v1/models` at the task's start;
- `limit` set to the welcome's `contextSize` for context and input, and its `maxTokens` (or `DEFAULT_MAX_TOKENS`) for output;
- `compaction.reserved` 12,288 (`COMPACTION_RESERVED_TOKENS`).

**The environment of uid 1001** (`taskEnvironment`) is exactly:
- `PATH`;
- `HOME` and `XDG_CONFIG_HOME`, the read-only folders above;
- `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME` and `TMPDIR`, fresh under `/tmp/opencode-task/` for each task;
- `SHELL` `/bin/bash`;
- `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1`;
- the committer `asha coding agent <coding-agent@asha.invalid>`;
- opencode's five `OPENCODE_DISABLE_*` switches;
- `npm_config_update_notifier=false`.

opencode alone also gets `OPENCODE_CONFIG_CONTENT` and `OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX`. The SDK refuses to start when `/channel` or `/workspace` is writable by others (`refuseWritableByOthers`).

**The recipe.** [`recipes/coding.json`](../../recipes/coding.json) names the image `coding`, the `coding` ladder and no `chatTimeoutMs`. Its `folderTask` is `{callLimit: 40, opencodeBoundMs: 660000, memoryGiB: 2, cpus: 3}`, and its `messageTimeoutMs` is 2,550,000, which is `opencodeBoundMs` plus 1,890,000 for the agent's own waits. Each key's range and rule are on [Recipes](recipes.md#recipe). The team `teams/coding_docs/` has one member, `coder`, whose recipe is this one but for its `id`. The workflow `coding-docs` sends it the documentation task ([workflows](workflows.md)).

## The folder setting and the host git {#folder}

**The setting.** `asha --set-folder` and `--unset-folder` ([`src/cli/folders.ts`](../../src/cli/folders.ts)) write `ASHA_HOME/folders.json`, mode 0600. They never go through the daemon, and every writer holds `folders.json.lock`, waiting up to 10,000 ms (`FOLDERS_LOCK_WAIT_MS`). The file holds `recipes`, `teams` and, when a data folder was set, `dataFolders`, each of real paths; a fourth key is refused (`readFolders` in [settings.ts](../../src/daemon/repo/settings.ts)).

What may have a folder (`folderTarget` in [folder-target.ts](../../src/daemon/repo/folder-target.ts)):
- a recipe whose image says `"folder": true`, and whose model, or every rung of whose ladder, is a catalogue chat model served locally;
- a team with exactly one such member, which takes the team's folder.

`checkFolder` then refuses a path, naming the rule, in this order:
1. a parent folder reached through a symbolic link;
2. a path that is not there;
3. one outside your home folder, unless it is a folder named `asha-coding-test-*` directly inside the real `os.tmpdir()`;
4. the home folder itself, a path inside a dot-folder of it, or one inside `~/Library`;
5. one that `rootRefusal` refuses;
6. one that is, contains or lies inside the folder asha runs from, `ASHA_HOME`, another recipe's or team's folder, a team's data folder, or any recipe's or team's root;
7. last, R11's checks 1 and 2a (`checkRepositoryTop` in [preflight.ts](../../src/daemon/repo/preflight.ts)). A path that is not the top of a git work tree is refused as `not a git repository: access denied`.

Every comparison is between real paths, the stored folders resolved again at the check.

**At each launch** (`FolderGate` in settings.ts), before any container starts, the launch fails in turn:
- when no folder is set, naming `--set-folder`;
- when R10's checks, run again on the definitions as they are now, refuse the folder;
- when R11 refuses it, run in full;
- when another launch holds it, naming that launch.

The folder is held until the agent is gone and no repository route's work on it is left (`RepoRoutes.settled`).

**The host git invocation** (`HostGit.argv` in [git.ts](../../src/daemon/repo/git.ts)). Every `git` the daemon or the CLI runs on your folder is this, with standard input closed and a bound of 120,000 ms (`GIT_BOUND_MS`):

```
/usr/bin/env -i PATH=<the daemon's> HOME=<an empty folder under ASHA_HOME>
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0
    git -C <folder>
    -c core.hooksPath=<an empty folder> -c core.fsmonitor=false -c core.pager=cat
    -c protocol.allow=never -c fetch.fsckObjects=true -c transfer.fsckObjects=true
    -c merge.verifySignatures=false -c commit.gpgSign=false -c diff.external=
    -c gc.auto=0 -c maintenance.auto=false
    <command> …
```

Further rules of the shape:
- `diff` and `log` get `--no-ext-diff --no-textconv`.
- Only a `fetch` may add `-c protocol.file.allow=always`: R20's two fetches into the temporary repository and R24's fetch into yours.
- Only `status` gets `-c core.excludesFile=<path>`: your global ignore file, so that `status` sees the folder as you do.
- `push`, `pull` and `gc` are refused before anything runs, and so is any `config` but check 8's read (`GitCallRefused`).

The ignore file is found once per preflight and once per re-check by `lookupExcludesFile`. It runs `git config --global --get --path core.excludesFile` with your own `HOME`, in an empty folder, within 10,000 ms. When that names nothing, git's default is used, `$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`.

The daemon's empty folders are `ASHA_HOME/repo/{git-home,git-hooks,git-lookup}`, and its temporary repositories go in `ASHA_HOME/repo/tmp`; all are made fresh at each daemon start ([services.ts](../../src/daemon/repo/services.ts)). The CLI makes its own two empty folders under `ASHA_HOME` for the one command and removes them after.

## The preflight and its inert keys {#preflight}

`preflight` in [preflight.ts](../../src/daemon/repo/preflight.ts) runs before each copy-in and at each launch, and refuses the folder, naming the first rule that fails. **It runs the checks in the order 1, 2, 3, 8, 5, 6, 7, 4.** `status` runs the clean filters that `.git/config` defines, so nothing but `--version`, `rev-parse`, check 8's config read, `ls-files`, `ls-tree`, `check-attr` and `cat-file` runs before check 8 has passed.

| Check | Refused unless |
|---|---|
| 1 | `git --version` answers 2.32 or newer (`git is not installed on this machine`, `git 2.32 or newer is needed`) |
| 2a | the folder's real path is the top of a work tree (`not a git repository: access denied`, logged at error as a security violation) |
| 2b | the repository is not bare, keeps its git directory as the real folder `.git`, has no second linked worktree and no `objects/info/alternates` |
| 3 | `HEAD` is a branch that resolves to a commit |
| 8 | `.git/config`, read with `config --file .git/config --no-includes --list --null`, holds only inert or overridden keys, `core.repositoryformatversion` is 0, `core.bare` is false, and `.git/config.worktree` does not exist: `the repository's setting <key> may run a program; remove it to give asha this folder` |
| 9 | Withdrawn by the owner, 2026-11-28 ("It should work without restrictions. Fix the rules."): a repository's own opencode configuration and plugins run inside the member's container, which has no host mount and reaches models only through the harness; an added one is still flagged at the copy-out |
| 5 | no merge, cherry-pick, revert, bisect, rebase or sequence is in progress (each state file located with `rev-parse --git-path`) |
| 6 | the repository is not shallow, and `HEAD`'s tree has no `.gitmodules` and no `filter=lfs` attribute |
| 7 | `HEAD`'s tree has at most 100,000 entries (`TREE_MAX_ENTRIES`) |
| 4 | `status --porcelain=v2 --untracked-files=all`, with your ignore file, prints nothing; `ls-files -v` shows no skip-worktree or assume-unchanged entry |

Check 9 exists because opencode 1.19.4's core loads a project's top-level `.opencode/plugin(s)/` code, and the plugins its `opencode.json` names, even with project configuration switched off. Sparse checkout writes `extensions.worktreeConfig`, so check 8 refuses it.

**The inert keys** (`INERT_KEYS`), compared case-folded, `<n>` standing for any subsection:
- `core.repositoryformatversion`, `core.filemode`, `core.bare`, `core.logallrefupdates`, `core.ignorecase`, `core.precomposeunicode`, `core.symlinks`, `core.autocrlf`, `core.eol`, `core.safecrlf`, `core.quotepath`;
- `remote.<n>.url`, `remote.<n>.pushurl`, `remote.<n>.fetch`, `remote.<n>.tagopt`, `remote.<n>.prune`, `remote.<n>.gh-resolved`;
- `branch.<n>.remote`, `branch.<n>.pushremote`, `branch.<n>.merge`, `branch.<n>.rebase`, `branch.<n>.description`, `branch.<n>.vscode-merge-base`;
- `user.name`, `user.email`, `init.defaultbranch`, `pull.rebase`, `pull.ff`, `push.default`, `push.autosetupremote`, `fetch.prune`.

**The overridden keys** (`OVERRIDDEN_KEYS`) are allowed because the shape's `-c` wins over the repository's value: `core.hookspath`, `core.fsmonitor`, `core.pager`, `protocol.allow`, `fetch.fsckobjects`, `transfer.fsckobjects`, `merge.verifysignatures`, `commit.gpgsign`, `diff.external`, `gc.auto`, `maintenance.auto`.

Every other key is refused, including a harmless one not yet listed, such as `alias.st` (the owner's answer to `coding-agent-repo-programs`, 2026-11-26). A key is added to the list only with evidence that it runs nothing.

## The bundle copy-in {#copy-in}

The agent asks for its repository through `POST /agent/v1/repo/copy-in`, once per delivery, with no body. Which delivery the request is for comes from the agent's held deliveries, by the request's `traceparent` (`deliveryFor` in [routes.ts](../../src/daemon/repo/routes.ts)).

`copyInRepository` in [copy-in.ts](../../src/daemon/repo/copy-in.ts) does this, in order:
1. runs R11 in full;
2. makes `git bundle create` of `refs/heads/<branch>` alone into `ASHA_HOME/folder-results/<recipe or team>/<delivery id>/base.bundle`, refused over 1 GiB (`BUNDLE_MAX_BYTES`);
3. *(withdrawn by the owner, 2026-11-28: a path the credential deny list names, such as the harness's own `src/shared/credentials.ts`, is no longer refused; the scan for a stored secret value below still runs)*;
4. refuses an object reachable from the branch that holds a stored secret value: blobs, and commit and tag messages, read with `rev-list --objects` and `cat-file --batch`, which applies no filter, each scanned by the daemon's `SecretScanner`;
5. copies the bundle into the container as `/bundle/base.bundle` within 120,000 ms (`COPY_BOUND_MS`). The copy is a one-entry ustar archive, owned by root at 0444, streamed through `docker cp -a -` from a file opened without following a link (`copyBundleIn`, `bundleArchive` in [container-runtime/archive.ts](../../src/daemon/container-runtime/archive.ts)).

The route's whole work ends within 600,000 ms (`COPY_IN_BOUND_MS` in [src/shared/repo.ts](../../src/shared/repo.ts)). That figure stands after the studio run of 2026-11-28 measured a copy-in of at most 188 ms (three times that is 564 ms; the coding agent plan's step 9). It answers JSON once: `{ok: true, base, branch}`, or a refusal `{ok: false, reason, detail}` with status 200. The work is not tied to the request. When the request closes, the agent stops, its container exits or the daemon stops, the work ends at its next step, deletes `base.bundle` and logs `repo.abandoned`.

**In the container** (`runFolderTask` in [folder-task.ts](../../src/agent-sdk/folder-task.ts)):
1. Root empties `/work` and confirms it empty.
2. A refused copy-in is the reply, and nothing runs.
3. As uid 1001, `git clone --single-branch --branch <branch> --no-tags /bundle/base.bundle /work`, within 120,000 ms, then `git remote remove origin`. No ignored file, stash, other branch or `.git/` of your folder reaches the container.
4. The SDK reads the model id, makes the task's four folders and starts the shim's task.
5. It runs one `opencode run --format json --title <delivery id> -- <message>` in `/work`, bounded by `opencodeBoundMs`. The message follows `--`, so text that begins with `-` is never read as an option.

A message over 100,000 bytes (`PROMPT_MAX_BYTES`) is refused before any of this.

## The copy-out {#copy-out}

When opencode ends, however it ends, the task does this:
1. **Kills every uid-1001 process.** `kill -9 -1`, run as uid 1001, then `/proc` polled every 100 ms, the kill and the polls within one 10,000 ms (`killAndConfirm`, its deadline counted from before the kill, or from the bound's own kill when `opencodeBoundMs` ended a read held open). If one is left, the reply is `could not stop the task's processes; nothing delivered`, and the agent exits with no copy-out.
2. **Resets the clone's settings as root.** `/work/.git` must be a real folder of uid 1001. Its `config` is replaced, with exclusive create and no link followed, by a root-owned 0444 file holding only `core.repositoryformatversion` 0, `core.filemode` true and `core.bare` false. `config.worktree`, `info/attributes`, `commondir`, `objects/info/alternates` and `hooks/` are removed (`resetGitSettings`). A filter, hook or signing setting that the task planted runs nothing.
3. **Records the changes as uid 1001**, within 240,000 ms, with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`. Anything left uncommitted becomes one commit, `asha: changes the task left uncommitted`. When the tip is not the base, `git bundle create /tmp/opencode-task/result.bundle <base>..<branch>`. The kill runs again, whether or not a git step failed.
4. **Copies the result as root.** `/tmp/opencode-task` must be a real folder. `result.bundle` is opened with `O_NOFOLLOW|O_NONBLOCK`, so a link or a FIFO is refused, never followed or waited on. It must be a regular file of at most 1 GiB, and is copied to `/result/result.bundle` with exclusive create, root's at 0400 (`copyResult`).
5. **Asks for the copy-out**, `POST /agent/v1/repo/copy-out` with `{bundle, opencode: {exit, signal, pastBound}}`. `bundle` is false when the tip is the base or a step failed, and a failed step is the reply's first part: `could not record the task's changes: <reason>`.

**The daemon's checks** (`takeResult` and `checkResult` in [copy-out.ts](../../src/daemon/repo/copy-out.ts)):
- **The archive.** It is taken through the runtime's `copyOut` as a tar stream. It must be exactly one regular file named `result.bundle`, of at most 1 GiB counted as it streams, written into the task's folder with exclusive create and no link followed.
- **The temporary repository.** A bare repository is made under `ASHA_HOME/repo/tmp`, never yours. `base.bundle` is fetched in, then the result, under the shape's `fetch.fsckObjects` and `transfer.fsckObjects`.
- **The rules.** The result is refused whole unless all of these hold:
  - the bundle's only prerequisite is the base;
  - its only ref is `refs/heads/<branch>`;
  - `bundle verify` passes;
  - git's checks pass on its objects;
  - the tip descends from the base;
  - the tip's tree has at most 10,000 entries;
  - the fetched objects take at most 2 GiB (`FETCHED_MAX_BYTES`).

A refusal is answered `not accepted: copy-out refused: <reason>`, and your repository is untouched. The temporary repository is deleted when the copy-out ends, refused or not.

The route's whole work ends within 840,000 ms (`COPY_OUT_BOUND_MS`). That figure stands after the same run measured a copy-out of at most 469 ms (three times that is 1,407 ms). A bound that passes during these checks refuses the unchecked bundle. One that passes after they passed, during the re-checks below, keeps the checked result with the reason `the copy-out ran past its bound` (the owner's answer to `coding-agent-late-copy-out`, 2026-11-26). A copy-out with no bundle is answered `Nothing to deliver: the task left no commit.`

## The flagged paths and the fast-forward {#fast-forward}

**The flagged paths** (`flagReason` and `judge` in copy-out.ts) come from `diff --no-renames --name-status <base>..<tip>` and both trees. A changed path is flagged, with its reason, when it is:
- a symbolic link or a gitlink;
- `.gitmodules` or `.gitattributes`, anywhere;
- any path with a component that begins with `.`;
- any path under `node_modules/`;
- a file whose name is `opencode.json`, `opencode.jsonc`, `mise.toml`, `mise.local.toml`, `AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md` or `GEMINI.md`, or the path `mise/config.toml`. Each of these is one that another program runs or follows when the folder is opened.

Names are compared folded, `fold(s) = s.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC')` per component, since your folder is on APFS, which ignores case and Unicode normalisation. A change made through a symbolic link that the base or the tip tracks is judged as the path it changes, read from git's own trees, never the file system. Through the links:
- a path that resolves to a flagged path is flagged `read as <name> through a symbolic link: <reason>`;
- one that loops, passes 40 links or leaves the tree is flagged `read through symbolic links that loop, pass 40 links or leave the tree`;
- a link that leaves the tree, or whose target is over 1,024 bytes or components, flags every change.

The search is bounded by 1,000,000 steps (`LINK_STEPS_MAX`) and by the route's deadline. Every path not yet judged when it stops is flagged.

**The fast-forward** (`recheck` and `fastForward` in [deliver.ts](../../src/daemon/repo/deliver.ts)) runs only when the result is accepted and nothing is flagged. Each re-check keeps the result, with its reason, when it fails:
1. `HEAD` is still your branch, else `another branch is checked out`;
2. `HEAD` is still the base, else `the branch has moved on since the task began`;
3. checks 8 and then 4 still pass, else `a setting R11's check 8 refuses was added meanwhile: <key>` or `changed or untracked files in the folder: <paths>`;
4. no path the tip adds exists in your folder, ignored or not, else `a file where the task adds one: <paths>`.

Only then does it run `git fetch -q --no-tags --no-write-fetch-head <temporary repository> refs/heads/<branch>` and `git merge -q --ff-only --no-overwrite-ignore <tip>`, each within 120,000 ms. No other ref of your repository is created, moved or deleted.

A failed fetch or merge, or a branch that is not then at the tip, is `the fast-forward failed`: every ref and file is as it was, and any fetched objects stay, referenced by nothing. A merge cut by its bound is `the fast-forward was interrupted`; any `index.lock` it left is named in the answer and never removed. A fetch or merge that has begun is never stopped: the daemon's stop waits for it.

**What is kept.** In every kept case, `result.bundle` stays in `ASHA_HOME/folder-results/<recipe or team>/<delivery id>/`, each path component matching `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$`. The 20 newest task folders per recipe or team are kept (`RESULTS_KEPT`, `pruneResults`); a dead task's folder, a `base.bundle` left by a daemon killed between its copy-in and copy-out, is removed whole at the next prune. The answer (`outcomeText` in [src/shared/repo.ts](../../src/shared/repo.ts)), which the agent's reply carries after opencode's last text:
- lists the flagged paths first, after `Read these before you apply it: another program may run them:`;
- then `Kept outside the repository: <reason>.`, `The result: <path>` and `Next step: <command>`.

[The CLI page](../cli/index.md#folders) gives each reason's next step. After a fast-forward, the reply gives the base and the tip, and says ``Review these commits before you run anything in the folder; `git reset --keep <base>` undoes them.``

## The acceptance {#acceptance}

A single agent's result is accepted when, and only when, opencode exited 0 inside `opencodeBoundMs` and the copy-out passed every check (`notAccepted` in deliver.ts). Otherwise the result is kept, never fast-forwarded, with the reason `not accepted: opencode exited <code or signal>` or `not accepted: opencode ran past its bound`. Its next step is `git pull --ff-only <bundle> <branch>`. A task whose kill left a process sends no copy-out, so it is never accepted.

No test command runs. A single agent has no record of the repository's commands, and a command chosen from the repository's own files would let the repository choose what runs on your machine. What guards you is the flagged paths, the re-checks of your folder, the reply's review sentence, and an undo that is one command. The coding team's tester, reviewers and eval are where the quality of the work is judged ([coding_team](modules-coding-team.md)).

## A second message, a stop, and the call bounds {#busy}

**A second message.** While a task runs, a second message is answered at once, `busy: a task is running (<its delivery id>); send this again when it has answered`, and acked. Nothing changes (`serveAgent`'s `whileBusy` in [src/agent-sdk/index.ts](../../src/agent-sdk/index.ts), `busyText`).

**The shim.** [`LoopShim`](../../src/agent-sdk/loop-shim.ts) forwards each call with only `content-type`, the token and the delivery's `traceparent`. It refuses:
- a call outside a task (`not_in_task`);
- one past `callLimit` (`call_limit`);
- a streamed call that does not ask for usage (`usage_required`);
- a body over 1 MiB (413);
- any other path (404, `shim.path_refused`).

An answer with no usage becomes an error. A call has no clock on its whole length: it ends only on silence, opencode's own `headerTimeout` before the head and `chunkTimeout` after any byte (`shim.call_timed_out`).

**A stop.** A stop of the agent or of the daemon waits no longer for a coding call than for any other agent: `AGENT_DRAIN_MS` 2,225,000 ms. A call still in flight is then cut, and the delivery is logged unfinished.

## The records {#records}

**The daemon logs** through `src/daemon/log.ts`, each with the recipe or team and the delivery. The full table is on [Architecture](index.md#logs).

| Event | Level | Fields |
|---|---|---|
| `repo.preflight_refused` | error with `violation: "not-a-repository"` for check 2a; else warn | `check`, `rule`, `detail` |
| `repo.copied_in` | info | `base`, `branch`, `bytes` |
| `repo.copy_in_refused` | warn | `reason`, `detail` |
| `repo.copy_out_refused` | warn | `reason`, `detail` |
| `repo.copied_out` | info | `tip`, `commits`, `flagged` |
| `repo.fast_forwarded` | info | `base`, `tip` |
| `repo.kept_in_record` | info | `reason`, `bundle` |
| `repo.nothing_to_deliver` | info | — |
| `repo.abandoned` | warn | `step`, `reason` (the request closed, the agent stopped, its container gone, the daemon stopping), `deleted`, `kept` |

**The agent logs** in its own log:
- `opencode.exited`, with `delivery`, `exit`, `signal`, `durationMs` and `calls`;
- each line opencode writes, as `opencode.output` `{delivery, stream, line}`, at most 1 MiB a task, then one `opencode.output_truncated`;
- `opencode.output_unclosed`, when a process of uid 1001 held opencode's output open past its bound;
- the shim's `shim.call_ended`, with `status`, `ms`, `firstChunkMs`, `longestGapMs` and `tools`.

The task's result, kept or not, is its reply and, when kept, `result.bundle` in its task's folder.

**The tests.** The unit tests that run the host's real `git` on repositories they make, hostile ones among them, are `tests/unit/repo-{preflight,copy-in,copy-out,deliver,routes,settings}.test.ts` and `cli-folders.test.ts`. The agent's side is `folder-task.test.ts`, `loop-shim.test.ts` and `coding-image.test.ts`. The isolation suite `tests/agents/coding-isolation.test.ts` is in the gate, and the studio test is `tests/agents/coding-agent.studio.test.ts` ([Testing](../testing/index.md)).

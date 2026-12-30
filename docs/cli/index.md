---
title: asha CLI Reference
description: Every asha command and flag — syntax, what it does, what goes to stdout and stderr, exit codes, how the CLI finds or starts the daemon, and the environment it reads.
---

# Command line interface

`./asha` is the one command: it posts messages, launches and watches agents, and manages the daemon.

<div class="facts"><span>verified 2026-09-29</span><span>asha 0.1.1</span><span>Node ^24.0.0</span><span>code: <a href="../../src/cli/commands.ts">src/cli/commands.ts</a></span></div>

> [!SUMMARY]
> - Build once with `npm install && npm run build`; `./asha` never runs npm.
> - Results go to stdout. stderr carries only what you must see — `✗` errors, `⚠` warnings, the one `›` line saying which user ID your login name was sent as, when it had to be converted, and a launch's `› model_ladder:` line, which names the model a recipe's model ladder gave the launch (printed whenever the daemon sends it, which a launch does once ladder resolution is built), and a workspace team's launch's `› kept_results:` line, which counts the coding team's records holding a `result.bundle` under `coding-team-runs` in asha's home (`~/.simplyautonomous/harness` unless `ASHA_HOME` names another) and their total size, since nothing removes those but you — unless you add `--verbose`, which adds the `›` progress lines and the models' output as they generate it.
> - `--interactive` keeps a session open: type a message per line, `/watch on` for the whole channel, `/quit` or Ctrl-D to leave.
> - Exit `0` success, `1` failure, `2` malformed command line, `130` Ctrl-C in an interactive session.
> - The daemon starts itself when needed and runs until `asha --stop` (`./asha --stop` in a checkout); stop it after a rebuild or `brew upgrade asha`, then `asha --start` starts it again without opening anything. [`asha --install-service`](#service) has macOS start it at every boot.
> - Walkthrough with real output: the [guide](guide.md); past corrections: [history](history.md).

<style>
  /* Page-local: keep a flag like --launch on one line in the first column. */
  td:first-child code { white-space: nowrap; }
</style>

## Build time and run time {#build-run}

| Stage | Command | What happens |
|---|---|---|
| Build time | `npm install && npm run build` | After any source change, and after every `git pull`; `build` is `rm -rf dist`, the [build stamp](#build-stamp)'s `begin`, the compilers and bundlers, and the stamp's `finish` ([package.json](../../package.json)). |
| Run time | `./asha …` | The [`asha`](../../asha) script follows symlinks, [checks Node and the build](#launch-checks), and runs `exec node dist/src/cli/main.js "$@"`. Unbuilt, it prints ``asha: not built — run `npm install && npm run build` in <repo> first`` to stderr and exits `1`. |

- [`main.ts`](../../src/cli/main.ts) passes the `CliContext` that [`process-context.ts`](../../src/cli/process-context.ts) builds for this process (streams, `fetch`, spawning, signals, the process table (`isAlive`, `processRunning`, `processCommand`), the clock a start's and a stop's polls read (`now`, `sleep`), the file system check a session's command word gets (`pathExists`), [bounds](#bounds)) to `runCli` in [commands.ts](../../src/cli/commands.ts), and exits with the code it returns.
- The build fingerprint: 12 hex digits of a sha256 over every `.js` file under `dist/` (`buildFingerprint` in [src/shared/build.ts](../../src/shared/build.ts)).
- Symlink the script onto your PATH to run it anywhere; it uses the first `node` there.

### What `./asha` checks before it runs {#launch-checks}

Two checks, in this order, before anything of the build is read or run (leftover 74; the owner's `./asha --login`, 2026-12-19, ran on Node 22.13.1 over a `dist/` built 12 days before its source and ended in a stack trace for `ManifestInvalid: module app_chat: application.api: unknown field`; policy R282: a blocked state says how to fix it). Each is one line on stderr and exit `1`; under launchd the line is in `server.log` and counts as a start in which the server never ran.

1. **Node.** `node --version` must name the major of `engines.node` in [package.json](../../package.json), `^24.0.0` today (the script's `NODE_RANGE`, which `tests/unit/node-version.test.ts` holds equal to `engines`): `asha: Node.js 22.13.1 found, ^24.0.0 needed (engines in package.json) — get it with: brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH"` (the README's route: `node@24` is keg-only, so the second command puts it first on the PATH). For a Node under `~/.nvm` the hint is `nvm install 24 && nvm use 24`; with no `node` on the PATH, `Node.js not found`; a `node` that cannot say its version (a broken shim that exits non-zero) is refused as `unknown`, never left to end the script with no line. A release's install has Homebrew's own `node@24` first on the PATH, so this holds there too. It costs one `node --version`, about 30 ms of a start's 160.
2. **The build, in a git checkout** (a folder with a `.git`; a release's files have none and are never judged). `dist/` must be what `npm run build` made of the source beside it, or the script says `asha: this asha was built from older source (…): run `npm install && npm run build` in <folder>`, naming the commit the build began at and where the checkout is now, with `uncommitted changes` when it has them. A dist built before the stamp existed says `(this build predates the build stamp)`; one whose build was cut short, `asha: this asha's build did not finish (it has no end mark): …`. Where the script cannot look (`find` fails) it says `asha: could not look for changes to the source (find failed), going on` and goes on. *Verified 2026-12-19 at asha 0.2.14 (this section, the stamp and the invalid-module page below); the page's header facts are older.*

### The build stamp {#build-stamp}

How the second check can be cheap and never wrong about a correct build ([tools/build-stamp/stamp.mts](../../tools/build-stamp/stamp.mts); [tests/unit/build-stamp.test.ts](../../tests/unit/build-stamp.test.ts), [tests/unit/launcher-checks.test.ts](../../tests/unit/launcher-checks.test.ts)):

- **What is stamped.** `npm run build` runs `stamp.mts begin` right after it clears `dist/`, which writes `dist/build-stamp.json` — `{format, inputs, commit, startedAt}`, and `unjudged` when `inputs` is `null` — and `stamp.mts finish` as its last step, which writes `dist/build-done`. `inputs` is a sha256 over the content of exactly the files the build reads, by name and by type, as the working tree holds them when the build **begins**: the `.ts` files of `src/`, `images/*/src/` and `modules/app_*/src/` (the three compiler projects' own includes), each application's `static/` files and `module.json`, `tools/apps/bundle.mts`, `tools/agent-packages/build.mts` and the three `tools/demos/` loader files the build scripts run under, `package.json`, `package-lock.json` and the four compiler projects. **A file the build never reads cannot make a correct build stale**: an editor's swap file (`.a.ts.swp`), a backup, a note or a data file under `src/`, an untracked file of any other type, a tracked `.json` of `src/` (the build reads none), the evals (compiled into `dist/evals/` for the eval tools; `./asha` never runs them), the tests, the docs, and the data the daemon reads from the tree at run time (recipes, teams, the catalogue, the other modules). A file git ignores is not source and is not looked at. `tests/unit/build-stamp.test.ts` holds the list to the compiler projects' `include`s and to the scripts `npm run build` runs and what they import in `tools/`.
- **Why content, taken at the start, and not a timestamp or `HEAD`.** A `touch`, a commit that changes only `docs/` or `tests/`, a `git checkout` there and back, uncommitted work committed unchanged: none changes what the build read, so none changes the digest, and **no correct build is refused**. A build begun on uncommitted work is current while that work stands. A file edited while the build runs makes it stale, never current, since what the compiler read of it is not known. The digest is made from git's own index: one `git ls-files -s` for the tracked files' blob ids, and a hash only of the files that are modified or untracked (`git hash-object`, as `git add` would store them), so a clean tree reads no file.
- **The cheap half.** The script's own test costs about 10 ms: a `find` over the inputs' folders (skipping `node_modules` and `__pycache__`, and looking only at the names the build reads — `.ts`, `.mts`, `.mjs`, `.js`, `.json`, `.css`, `.svg` — so a swap file or a note never sends it anywhere) for a file newer than `dist/build-stamp.json`. A missing stamp or end mark, a stamp of a build nobody could judge, or such a file, sends it to `node tools/build-stamp/stamp.mts check` (about 140 ms), which compares the digests and refuses only when they differ; a touched file the digest agrees with costs that check at every start until the next build. Nothing newer than the stamp cannot have changed, so the cheap half only ever rules staleness out. **Its one limit:** a file whose content changes while its mtime stays older than the stamp (a copy that keeps the old time, a clock set back) is not seen until the next build or the next newer file.
- **When it cannot tell, the build is never failed and a start is never refused.** Where git cannot run when `npm run build` begins (git missing, `dubious ownership`, too slow), `begin` says so in one line — `asha: could not stamp this build (git could not read the source when it was built: git ls-files failed: …); ./asha will not be able to tell whether it is current` — stamps the build as one nobody can judge (`inputs: null`, with the reason), and the build goes on; a build made where there is no `.git` is stamped the same way. `./asha` then says, in one line at each start in that checkout, `asha: cannot tell whether this build is current (<why>), going on; run `npm install && npm run build` where git works to stamp it`. A `check` that cannot run git, or that git does not answer within 5 s in all its calls together, says `asha: could not check that this build is current, going on (<why>)` and returns `0`. Every git call runs with `--no-optional-locks`, so a start never takes the index's lock from a `git status` or a commit someone else is running.

### An invalid module at the top {#manifest-invalid}

A `module.json` this build does not accept, which reaches the top of `main.ts` (`ManifestInvalid`, the module's id, the field and why), is printed as words and exit `1`, not as a stack (`src/cli/top-level-error.ts`): `✗ module app_chat: application.api: unknown field`, then which file it is — `This build of asha does not accept that part of module app_chat's module.json: <folder>/modules/app_chat/module.json, or <home>/modules/app_chat/module.json if you installed it.` — then both likely causes with their fixes: `If asha was updated and not rebuilt, its build is older than the module.` and, in a git checkout, `Rebuild it: run `npm install && npm run build` in <folder>.` (in a release's files `Update it: run `brew upgrade asha`.`), and `If not, that part of the file is wrong: correct it, or `asha --uninstall-module id=<module>` removes a module you installed.` (A checkout's build older than its source is refused earlier, by the script, so a `ManifestInvalid` that gets here is as likely a file that is itself wrong.) The error is found as a cause of another as well. Any other failure keeps its stack.

## Synopsis {#synopsis}

`USAGE` in [commands.ts](../../src/cli/commands.ts), as `./asha --help` prints it (re-taken from `USAGE` on 2026-10-02, when `docs/plans/archive/patterns-phase-3.md` added a message's budget; taken from the built `USAGE` itself on 2026-10-02, when `--portal` was added; the module commands were added the same day; captured from the built CLI 2026-09-30 before that).

```
asha — Autonomous Simple Harness for Agents

usage:
  asha [user=<id>] [recipe=<recipe>] [channel=<channel>] [to=<handle> | topic=<topic>]
       [file=<path> ...] [posts=<n>] [tokens=<n>] message=<text>
                   post a message to a channel (default "main"), first
                   bringing the recipe's agent online there if one is named;
                   to= sends it to one agent (e.g. to=hewo-1), to=everyone
                   to every agent, topic= to the agents of a team that
                   subscribe to that topic. Without any of them (or recipe=)
                   it goes to the entry member team.json names for the one
                   team online there (e.g. generator-1), or to everyone when
                   no team is; refused, naming the choices, when more than
                   one team or agent could be meant. posts= and tokens= are
                   its conversation's budget: the agents' messages in it (1
                   to 32; 32 without it) and their model calls' tokens (1 to
                   1,000,000; none without it), past which it ends. user=
                   says who you are (e.g. user=alice); without it you are
                   your login name on this Mac, made to fit a user ID
                   (John.Smith is sent as john-smith, and says so). file=
                   attaches a file (repeat it for more, at most 10): every
                   agent on the channel can read it. Prints the replies
                   meant for you, saves the files an agent returns as
                   ./asha-files/<channel>/<name>, and returns once no agent
                   is still working on it
  asha [user=<id>] [channel=<channel>] conversation=<id> message=<text>
                   answer what an agent asked you: the line "? <handle> is
                   waiting for your answer" gives this command, its
                   conversation= filled in
  asha --interactive [user=<id>] [recipe=<recipe>] [channel=<channel>] [to=<handle>]
                   type messages into the channel, one per line, and see the
                   replies, each line addressed as a message is. A word in a
                   line that is a file's path (it has a / or starts with ~/;
                   drag a file in to type it) attaches that file. /watch on
                   shows everything on the channel, /watch off only your
                   replies again; /quit or Ctrl-D leaves; Ctrl-C leaves at
                   once (exit 130), abandoning the reply to a message still
                   being worked on
  asha --launch recipe=<recipe> [channel=<channel>]
                   start a new agent for the recipe on a channel (another
                   one, if one is already there) and print its handle
  asha --launch team=<team> [channel=<channel>]
                   start every member of teams/<team>/ on a channel, each
                   under its own name, and print their handles, one a line
  rung=<ladder>:<model>
                   with --launch, recipe=, --interactive or --run-workflow:
                   the rung a recipe's model ladder takes in place of the
                   one the daemon would choose, once per ladder
  asha --watch [channel=<channel>]
                   print every message on the channel as it happens, until
                   Ctrl-C
  asha --run-workflow name=<name> [user=<id>]
                   run workflows/<name>/: launch its team on a channel of its
                   own, send its prompt to the member it names as you, print
                   the reply and save its files as ./asha-files/<channel>/,
                   then stop the team (unless the workflow says "stay")
  asha --portal [user=<id>]
                   open the portal, asha's web page, in your browser: every
                   command here, a live picture of a channel's agents, and
                   their telemetry; user= says who you are there
  asha --app <application> [user=<id>]
                   open an application, a page of its own for one team, in
                   your browser; <application> is its name (one the daemon
                   does not serve is answered with the ones it does); user=
                   says who you are there, except for an application with an
                   API, which always uses this Mac's account
  asha --start     start the daemon in the background if it is not running,
                   and print its pid and version; opens nothing (after an
                   update: asha --stop, update, then asha --start)
  asha --server    run the harness daemon in the foreground
  asha --status    report whether the daemon is running, and its agents
  asha --stop      stop the daemon and every agent it runs
  asha --install-service
                   start the daemon by itself whenever this Mac starts, with
                   no one logged in, and again if it fails (with FileVault on,
                   once the disk is unlocked); macOS asks for an administrator
                   password
  asha --uninstall-service
                   undo --install-service, and stop the daemon
  asha --restart   with the service installed, stop the daemon and start it
                   again, on the new version after brew upgrade asha
  asha --stop channel=<channel>
                   stop one channel's agents, then every model server no
                   agent still needs; the daemon keeps running
  asha --list-state
                   list what persisted agents and teams have saved: one line
                   per saved asset and per agent's unsaved messages, then the
                   total
  asha --reset-state all | channel=<channel> [name=<name> [team=<team>]] [--yes]
                   remove saved state: everything, a channel's agents and
                   board, or one agent (team= for a team member); all and
                   channel= list what goes and ask you to type reset (--yes
                   when not at a terminal)
  asha --reset-state channel=<channel> [name=<name> [team=<team>]] user=<id> [--yes]
                   erase one user's saved memory, and their files in a saved
                   workspace whose image can erase them, from the agents
                   named, and their lines from the channel's transcript;
                   without name=, their notes in every team too; files and
                   boards are shared by every user and are kept
  asha --transcript channel=<channel> [conversation=<id>] [since=<YYYY-MM-DD>]
                   print a channel's transcript turn by turn: every message
                   in full, each model call's thinking, reply and tool
                   calls, and each module call's arguments and result, from
                   the files the daemon keeps 14 days (logs/transcripts/);
                   conversation= one conversation, since= from that UTC day
  asha --install-module path=<dir> [archive=<file>] [--yes]
                   install a module from a directory (from this repository's
                   modules/, or a separate package): its files, licences and
                   tool descriptions are checked and summarised, and you type
                   yes (--yes when not at a terminal); a command plugin also
                   needs archive=, its release downloaded from the URL its
                   manifest names. Refused while a daemon runs
  asha --uninstall-module id=<id> [--yes]
                   remove an installed module and its secrets. Refused while a
                   daemon runs
  asha --set-secret module=<id> name=<NAME>
                   store a module's secret, read from standard input (pipe it
                   in: pbpaste | asha --set-secret …); prints only its length
  asha --enable-module id=<id> conversation=<usd> day=<usd> month=<usd>
                   turn on a metered module, with what it may spend in one
                   conversation, one day and one month (UTC), each at most its
                   approved cap
  asha --approve id=<id> [--yes]
                   see a held call an agent asked to make, and approve it by
                   typing yes (--yes when not at a terminal): asha then makes
                   exactly that call, once, and the agent tells you what
                   happened
  asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>
                   create asha's own colima VM (the profile asha, which mounts
                   no folder of this machine) at these sizes; not needed: asha
                   creates it at sizes it works out from this machine the
                   first time it runs anything. Refused when the VM exists
  asha --resize-vm cpus=<n> memoryGiB=<n>
                   stop asha's own VM and start it again at these CPUs and
                   memory, its disk kept; refused while an asha daemon runs
                   or a container runs in the VM
  asha --set-folder recipe=<id>|team=<id> path=<path>
                   the git repository a folder agent, or a team's one folder
                   member, works on: the top of a work tree inside your home
                   folder, never a dot-folder, ~/Library, asha's own folders or
                   another's folder; a folder that is not a repository is
                   refused as a security violation
  asha --unset-folder recipe=<id>|team=<id>
                   forget the folder set with --set-folder
  asha --set-data-folder team=<id> path=<path>
                   the folder a team whose team.json says "dataFolder": true
                   reads its data from and stages datasets in: never /, your
                   home folder or one holding it, ASHA_HOME, ~/Library, a
                   credential folder, a path through a link, or a folder that
                   is, holds or lies in a coding folder
  asha --unset-data-folder team=<id>
                   forget the data folder set with --set-data-folder
  asha --login [no-browser] [agree[=<user name>]] [user=<id>] [cloud=<address>]
                   bind this server to your SimplyAutonomous.AI account: it
                   is named after this computer, you confirm its code on the
                   website (a browser opens, or scan the code shown) and
                   approve from the email sent to you; its daemon then checks
                   in about once an hour. Run it as the user the daemon runs as.
                   Where the cloud offers it, it first shows what the
                   account's browser may read and write, and asks you to
                   agree, then names the account bound and asks once more;
                   agree: agree to the text without being asked. Off a
                   terminal only agree=<user name>, naming the account bound,
                   opens the channels. user=<id>: the user the website's
                   messages are posted as (your login name by default)
                   Once bound it asks whether to turn on all Cloud Connect
                   features, yes by default; a no leaves them off, and
                   asha --cloud all on turns them on later. On a server
                   bound before the hardware notice existed it asks once
                   about hardware
  asha --logout    unbind this server and remove its key from this machine
  asha --cloud status
                   whether this server is bound, to whom, its last and next
                   check-in, its live connection, telemetry, this machine's
                   memory and the models its agents use, hardware, channels,
                   file storage and remote inference
  asha --cloud all on [user=<id>] [agree[=<user name>]] [models=<id>[,<id>…] [max=<1-4>]]|off
                   on: turn on live, channels, telemetry, file storage, apps,
                   hardware and sharing, each as its own command below does,
                   showing every text not yet agreed to, and remote inference
                   where models= names its models. off: turn all eight off,
                   asking nothing
  asha --cloud live on|off
                   let the website open live sessions with this server, or not
  asha --cloud telemetry on [agree]|off
                   let a live session see this server's load, or not; on a
                   server approved for text 3 or 4, on shows text 5 first and
                   takes Enter, or off a terminal agree
  asha --cloud sharing on|off
                   let the accounts invited on the website use this server as
                   operators, or not
  asha --cloud channels off|watch|on [user=<id>] [agree[=<user name>]]
                   let the account's browser read and write this server's
                   channels (on), only read them (watch), or neither (off);
                   raising them names the account bound and takes Enter, or
                   off a terminal agree=<user name> naming it
  asha --cloud artifacts on [agree]|off
                   copy files agents return in relayed conversations to the
                   website for 7 days (on, after its agreement), or stop (off)
  asha --cloud inference on models=<id>[,<id>…] [max=<1-4>]|off
                   let your own paired connector (asha --connector) use these
                   chat models of this server, at most max requests at once
                   (2 by default), or stop (off)
  asha --cloud hardware on [agree]|off
                   let each check-in tell your account what machine this is:
                   model, chip, CPU and GPU core counts, memory, disk size
                   and macOS version (on, after its notice and your
                   agreement, which a server bound before the notice existed
                   is asked once at --login), or stop (off)
  asha --connector pair [cloud=<address>] [no-browser]|serve [port=<n>]|key|status|forget
                   on your own computer, the connector to your paired ASHA
                   server: pair it with one of your servers (pair), serve
                   that server's models to your tools on 127.0.0.1 (serve),
                   a new local key for your tools (key), what it is paired
                   with (status), or unpair it here and in the cloud
                   (forget). It never starts the daemon
  asha --accept-all-licenses
                   by itself: agree, launching nothing, to every model licence
                   and pack notice this home has not agreed to, print them, and
                   save the yes as a launch's is (so the website's Chat and
                   every team then start without asking); says so when none
                   is outstanding. Needs no daemon
  asha --help      this text

  --verbose        with any command: also print progress on stderr (the
                   steps of bringing an agent online, your message and user
                   ID, each file attached, agents' internal messages and
                   status, the daemon starting on its own) and the models'
                   output as they generate it
  --accept-all-licenses
                   with a message, --interactive, --launch or --run-workflow
                   (by itself it is the command above): agree, without being
                   asked, to the model licences and pack notices a launch is
                   refused for. Without it, a launch in a home that has not
                   agreed to them lists them on stderr and asks you to type
                   yes at a terminal (the portal asks in a dialog); off a
                   terminal it fails. A yes is saved: a licence or notice is
                   asked again only when added or changed, at the first
                   launch that uses it. --yes never agrees

asha prints only each command's output on stdout; errors (✗) and warnings (⚠)
always go to stderr. The daemon starts on its own when a message,
--interactive, --launch, --run-workflow or --watch needs it.
```

## How arguments are read {#parsing}

`runCli` strips `--verbose` and `--accept-all-licenses` ([licences](#launch)) wherever they appear and refuses `--quiet` wherever it appears ([below](#verbose)); `--accept-all-licenses` with nothing else on the line, `--verbose` aside, is the [command that agrees to every outstanding licence](#accept-all-licenses), never the usage; `--interactive` anywhere starts a [session](#interactive) with the rest (`parseInteractiveArgs`); then a first `--launch` or `--run-workflow` takes the rest, `--watch` too; `--start` takes nothing after it (anything is `--start takes nothing` and the usage, exit `2`); `--server`, `--status`, `--stop` or `--help` runs only alone; anything else is a message (`parseConversationArgs`).

Arguments are `key=value` (`parseKeyValues`): known keys, once each, non-empty, split at the first `=`. Quote spaces: `message="Please say: Hello World."`.

A malformed line prints the reason and usage to stderr and exits `2`, contacting no daemon (run 2026-09-27):

| Command line | stderr, first line |
|---|---|
| `./asha` | `nothing to do` |
| `./asha recipe=hello-world` | `missing message=` (from the [guide](guide.md#errors)) |
| `./asha message=` | `message= is empty` |
| `./asha message=a message=b` | `message= given twice` |
| `./asha bogus=1 message=x` | `unrecognized argument: bogus=1` |
| `./asha --help extra` | `unrecognized argument: --help` |
| `./asha --launch` or `./asha --launch channel=x` | `--launch takes recipe=<recipe> and optionally channel=<name>` |
| `./asha --watch foo=1` | `--watch takes only channel=<name>` |
| `./asha --quiet message=x` (anywhere) | `--quiet is gone: asha is quiet by default; add --verbose for progress` |
| `./asha --interactive message=x` | `--interactive takes no message=: type each message after it starts` |
| `./asha --interactive file=a.txt` | `✗ file= is for a single message: in --interactive, a path in a line attaches its file` |
| `./asha --interactive --watch` (or `--launch`, `--status`, `--stop`, `--server`, `--help`) | `--interactive cannot be combined with --watch` |

The daemon checks values: a channel matches `^[a-z][a-z0-9-]{0,31}$` (`NAME_PATTERN` in [protocol.ts](../../src/shared/protocol.ts)); a typed `user=` is `user-<n>` (`n` at most 9007199254740991) or such a name, not ending `-<number>`, not `asha` — the user-ID rule, `userIdProblem` in [protocol.ts](../../src/shared/protocol.ts), which `claimUser` in [src/daemon/channel/index.ts](../../src/daemon/channel/index.ts) applies. The CLI does not check a typed `user=`: `✗ the daemon rejected the message: HTTP 400: {"error":"\"Bob\" cannot be a user ID: a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens"}` (the daemon's JSON body, as printed), exit `1`.

## Commands {#commands}

Functions are in [src/cli/commands.ts](../../src/cli/commands.ts); real output is in the [guide](guide.md).

### Post a message <span class="badge built">built</span> {#message}

```
./asha [user=<id>] [recipe=<recipe>] [channel=<channel>] [to=<handle> | topic=<topic>] [file=<path> ...] [posts=<n>] [tokens=<n>] message=<text> [--verbose]
./asha [user=<id>] [channel=<channel>] conversation=<id> message=<text> [--verbose]
```

| Argument | Meaning |
|---|---|
| `message=` | Required; an `input` that starts a conversation. |
| `channel=` | Default `main` (`DEFAULT_CHANNEL`). |
| `recipe=` | Bring the recipe's agent online first, or reuse one (`› agent: hewo-1 already online on main`). |
| `to=` | One agent (`to=hewo-1`); unknown: `✗ unknown_handle: …`. `to=everyone` sends to every agent on the channel, looking nothing up. **Without `to=`** (and without `topic=`, `recipe=` and `conversation=`) the message goes to the **entry member** of the one team online on the channel — the member its `team.json`'s `entry` names ([recipes, team](../architecture/recipes.md#team); `docs/plans/archive/team-default-recipient.md` R3–R6, *since 2026-11-15*), `generator-1` for the Video Generation team — said with `--verbose`: `→ to generator-1, team video_generation's entry (to=everyone sends to every agent)`. The CLI asks the daemon for the channel's agents first (`GET /v1/telemetry?channel=`, within the stream idle bound), before any file is uploaded. With no team online, only agents launched alone, or a team whose entry is `everyone` (P12's), it goes to everyone. More than one team, a team beside an agent launched alone, or a team launched twice: `✗ the message names no agent and channel main has more than one it could mean: choose one of to=director-1, to=generator-1, to=everyone`, exit `2`, nothing posted. The team's entry member not online: `✗ team video_generation's entry member generator is not online on channel main: name the agent with to=<handle>, or send to=everyone`, exit `2`. A daemon of an older build, whose answer lacks the entries: `✗ the daemon listed channel main's agents without their teams' entries: it runs a different build than this asha. Run asha --stop to use this build.`, exit `1`. Each `--interactive` line is addressed the same way. |
| `topic=` | A topic (`docs/plans/archive/patterns-phase-3.md` R21): the message reaches the agents whose team member subscribes to it (`topics` in `team.json`, [recipes](../architecture/recipes.md#team)), framed as a message to everyone; none subscribed: `✗ unknown_topic: no agent on channel "<channel>" subscribes to topic "<topic>"`, exit 1, nothing posted. With `to=`, or not a name matching `/^[a-z][a-z0-9-]{0,31}$/`, a usage error, exit `2`. |
| `conversation=` | Answer what an agent asked (`docs/plans/archive/patterns-phase-3.md` R25, R27; [asking the user](../architecture/channel.md#asking)): the message goes to the asking agent in that conversation, and the command follows the conversation as for a new message. It takes only `channel=`, `user=` and `message=` — with `recipe=`, `to=`, `topic=`, `file=`, `posts=` or `tokens=` it is a usage error, exit `2`. The line `? <handle> is waiting for your answer: …` gives it whole. A conversation that does not wait for this user's answer — never asked, answered already, its window passed, its agent gone, ended, or another user's — is `✗ not_awaiting: <which>`, exit 1, nothing posted. |
| `posts=` | The conversation's budget of agent posts, a whole number from 1 to 32 (`docs/plans/archive/patterns-phase-3.md` R15); without it, 32. The agent post past it is refused and the conversation ends: `✗ budget_exceeded: conversation <id> reached its budget of <n> agent posts`, exit 1 ([the end of a conversation](../architecture/channel.md#ended)). Any other value is a usage error, exit `2`, as is `posts=` with `--interactive` or `--launch`. |
| `tokens=` | The conversation's budget of model tokens, a whole number from 1 to 1,000,000 (R15, R17); without it, none. Each model call's prompt and completion tokens are counted when it ends; the call that passes the budget ends the conversation: `✗ budget_exceeded: conversation <id> used <t> tokens of its budget of <n>`, exit 1. Refused as `posts=` is. |
| `file=` | Attach a file to the message; repeat it for more, at most 10 (`MAX_FILES_PER_MESSAGE`). A path, relative to the folder `asha` runs in, or starting `~/` for your home folder. Any file that cannot be attached refuses the whole message before anything is sent, exit `1` ([files](#files)). |
| `user=` | Who you are (`user=alice`), sent as typed and checked by the daemon. **Default: your login name on this Mac** (`os.userInfo().username`), converted to fit the user-ID rule — ASCII capitals lowercased, each `.` and `_` made `-`, nothing else changed (`loginNameToUserId`). A name the conversion changed is announced, with or without `--verbose`: `› your login name "John.Smith" is sent as user ID "john-smith"`. A name that still breaks the rule is refused before anything is sent, exit `1`: `✗ your login name "<name>" converts to "<converted>", which cannot be a user ID: <reason>; type user=<id> to choose one` — the reasons are four of the rule's five (1 to 32 characters of lowercase letters, digits and hyphens starting with a letter; not the issued form `user-<n>`; no other `-<number>` ending; not `asha`), the fifth, `user-<n>`'s `n` at most 9007199254740991, being for a typed ID only (a default in the issued form is refused first); if the name cannot be read, `✗ cannot read your login name: <error>; type user=<id> to choose one`. **Collisions:** names that differ only in case, `.`, `_` or `-` become one ID (`John.Smith`, `john_smith` and `john-smith` are all `john-smith`), and a converted name can equal one someone types (`user=john-smith`); within one home (`ASHA_HOME`) those are the same user, with the same memory, and nothing warns. Your login name is as unverified as a typed name (D2): anyone who runs `asha` can say they are anyone. Every agent on the channel receives the `user` field — including an agent granted a cloud service, which can pass it to that provider (the owner's answer to agent-persistence question 7, record `user-to-cloud`). Only a client of the control API that sends no `user` is issued a `user-<n>` (never reused, `users.json`). |

`converse` sends `POST /v1/conversations` (a `ConversationRequest`) and feeds each `ConversationEvent` of its server-sent event stream to `ConversationTracker`, returning once *settled*: posted, and `working` (agents with unacknowledged deliveries) empty.

Every `›` line below is printed only with [`--verbose`](#verbose); the reply text and the `✗` line are printed always.

| Event | Printed |
|---|---|
| `phase` | `› <phase>: <detail>`, e.g. `› model: qwen3-8b-q4_k_m cached` |
| `announced` | `› <handle>: <text>`, e.g. `› hewo-1: Hi` |
| `posted` | `› olga → main: …`, or `› olga → hewo-1 on main: …` with `to=` (the message's user ID) |
| `message`, kind `status` | `› hewo-1: ok` |
| `message`, kind `internal` | `› internal hewo-1 → hewo-2: …` (`all agents` when to everyone) |
| `message`, kind `output` | `› output hewo-1 → olga:`, then the reply text, **on stdout** |
| `message`, kind `output` carrying `asks` | as any output, then, always, on stderr: `? clerk-1 is waiting for your answer: asha user=olga conversation=<id> message="…"` (`channel=<channel> ` before `user=` when it is not `main`) — the command that answers it ([`conversation=`](#message)) |
| `agent_left` | `› <handle> left the channel: <detail>` |
| `model_delta` | the model's output as it is generated: `› <handle> <part>: ` — `thinking`, `text`, or the tool's name (`reply`) — then each fragment as it arrives, on one line; a new line whenever the call or the part changes ([deltas](#deltas)) |
| `model_done` | ends the open delta line of its call |
| `tool_start` | `› tool <handle> → <tool> (<summary>)`: a module tool call the daemon makes for an agent, begun ([`--watch`](#watch)); a laddered command's ends ` · about <s> s`, its rung's time on this host, or ` · first run here, no estimate yet` |
| `tool_progress` | `› tool <handle> → <tool> step <i> of <n> · about <s> s left`, or `step 1 of <n>` alone at the first step of a call with no estimate: its host server's step (*since 2026-11-05, `docs/plans/archive/image-generation.md` R25*) |
| `tool_done` | `› tool <handle> → <tool> done in <d>`, or `… failed (<reason>) after <d>` |
| `error` | `✗ <reason>: <detail>`, always |

- Silent: `status` (carries `working`, on every ack); the heartbeat comment resets the idle bound.
- Continuation lines are indented four spaces.
- `error` reasons (`ConversationErrorReason` in [protocol.ts](../../src/shared/protocol.ts)): `bad_request`, `unknown_recipe`, `unknown_team`, `unknown_image`, `prerequisite`, `container_runtime`, `model_fetch`, `model_server`, `engine` (the model's llama.cpp build could not be made ready, or failed its check: `<reason>: <detail>`, `docs/plans/archive/model-builds.md` R9), `image_build`, `agent_start`, `unknown_handle`, `attachment_failed` (the message's file could not be given to the channel's agents, or nobody is on it: nothing was posted), `slow_reader` (the CLI fell more than 1 MiB behind the stream, [the streams](../architecture/index.md#apis)), `pending_full` (a persisted agent the message is for holds 32 unsaved deliveries or 4 MiB of them: nothing was posted, [stopping](../architecture/channel.md#stop); the detail gives the record's size and bound and why it is full — its checkpoints failing since a time, with the commands that clear it ([saved state](#state)), or not failing, so it clears as the agent works), `identity_in_use`, `memory_egress_forbidden`, `state_image_mismatch`, `state_schema_changed`, `persist_mismatch`, `state_inside_git_tree` (the launch refusals of [saved state](#state)), `files_space_in_use` ([files](#files)), `module_refused`, `module_unavailable` ([modules](#modules)), `insufficient_resources` (the memory free now cannot hold what the launch would newly hold, or a model server's start at the launch was refused; the detail names what needs what and every term of the memory free, nothing started, `docs/plans/archive/resource-scheduler.md` R9), `unknown_topic` (a `topic=` no agent on the channel subscribes to: nothing was posted), `not_awaiting` (a `conversation=` answer the conversation does not wait for: nothing was posted), `budget_exceeded` (the conversation reached its `posts=` or `tokens=` budget, or 32 agent posts) and `restart_limit` (an agent working on it exited more often than its recipe's `restart` allows) — each the harness [ending the conversation](../architecture/channel.md#ended), `docs/plans/archive/patterns-phase-3.md` R13, R16–R18 — `api_invalid` and `api_version` (*since 2026-12-16*, `docs/plans/chat.md` step 7: the member an application names to serve its API did not describe it with a document the daemon would take, or described another major than its manifest names; the team was rolled back, [the routes](../architecture/index.md#apis)) and `internal`. *(Corrected 2026-10-02: this list left out `files_space_in_use`, `module_refused` and `module_unavailable`, the launch refusals of [files](#files) and [modules](#modules).)*
- A line from the harness itself that opens with `⚠` — `⚠ <handle>'s state is not being saved (<reason>); what it does from now on is lost when it stops`, `⚠ <handle> could not resume an agent's message from before the restart` — is printed on stderr always (`printConversationMessage`, `ConversationTracker`). Two belong to no conversation, so `--watch`, an interactive session and the portal show them, not a message command: `⚠ <handle>'s record of unsaved deliveries is full (<n> entries and <b> bytes; its bound is 32 entries and 4194304 bytes) and its checkpoints have failed since <time>, so messages to it are refused; to clear it: asha --stop channel=<channel>, then asha --reset-state channel=<channel> name=<name>[ team=<team>]`, once per run of failing checkpoints ([saved state](#state)); and a persisted channel's `⚠ channel <channel>'s state is not being saved (<reason>); what changes <where> from now on is lost when it stops`, once per daemon run at its first failed checkpoint, whichever of its board and its files failed — one save holds both, so neither is kept — `<where>` naming what its team persists: `on its board`, `in /channel`, or `on its board and in /channel`.

#### Files: attaching, and the files an agent returns {#files}

(`docs/plans/archive/agent-files.md` R1–R3a, R7, R8, R12a, R13; the daemon's side is [the channel file space](../architecture/channel.md#files).)

**Every channel has a file space**, `/channel` in each of its agents' containers. A file you attach is copied into it, and **every agent on the channel can read it, and so can every user's agents after you** — a channel's files are shared by everyone on it, as its board is. The agents see the file at `/channel/upload-<16 hex>/<name>`: each upload gets a folder of its own, so a second file of the same name never replaces the first, and two files of one name in one message land as `<name>` and `<name>-2` (a dot keeps its suffix: `a.tar-2.gz`). The message tells each agent, one line per file after its text: `Attached file: /channel/upload-…/notes.txt (120 bytes)`.

**Attaching.** `file=<path>` on a single message ([`--interactive`](#interactive) attaches by a path in a line instead). The CLI reads each file itself — the daemon never opens a path you name — through one open descriptor, after these checks, any failure printed `✗ <path>: <rule>` with exit `1` and nothing sent (`readAttachment` in [src/cli/attach.ts](../../src/cli/attach.ts)):

| Refused | Rule printed |
|---|---|
| a missing or unreadable file, or a link that does not resolve | `no such file`, `cannot be read (EACCES)`, `a link that does not resolve` |
| a path past the system's length limit, for a folder's name or the whole path | `the path is too long (ENAMETOOLONG)` |
| a folder, a FIFO, a device, a socket | `a directory, not a file`, `not a regular file` |
| a file with a second name (a hard link) | `has more than one name (a hard link)` |
| a file, or a folder on its path, swapped for a link or for another file between the check and the open | `changed while it was being opened` |
| a name the space cannot hold (`/`, a control character, `.` or `..`, over 255 bytes) | the name's rule |
| a path on the **credential deny list** | `on the credential deny list (<entry>)` |
| an eleventh file | `more than 10 files` |
| more than the space can hold — the `bounds` the daemon reports for it, 1,000 entries and 256,000,000 bytes until [an allowance](../architecture/channel.md#allowance) raises them — counted with the upload's folder, by what the daemon reports the space holds now | `channel <channel>'s file space would hold more than …` |

The **credential deny list** (`CREDENTIAL_DENY_LIST` in [src/shared/credentials.ts](../../src/shared/credentials.ts)) is compared on the path with every symbolic link resolved, after Unicode NFC and lower-casing (the Mac's disk ignores case): any path component `.aws`, `.ssh`, `.gnupg`, `.docker`, `.kube`, `.azure`, `.terraform.d`, `.password-store` or `.claude`; anything under `.config/gcloud`, `.config/gh`, `Library/Keychains`, `Library/Cookies`, `Library/Safari`, or the Chrome, Firefox and Microsoft Edge folders of `Library/Application Support`; a file named `credentials`, `credentials.*`, `.git-credentials`, `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.vault-token`, `.env`, `.env.*`, an SSH key (`id_rsa`, `id_ed25519`, … and their `.pub`), `*.pem`, `*.key`, `*.p12`, `*.pfx` or `*.kdbx`; and anything under `ASHA_HOME`. It matches names and paths only: **a secret written inside any other file is sent like any other text** — except asha's own two secrets, which the daemon refuses in any upload (below). *(Amended 2026-10-02 by `docs/plans/archive/portal.md` R8b, from the owner's answer to its question 6: this said names only, with no exception.)*

**What is sent.** A file is taken whether or not any agent or team is running; a message needs one to read it, so with nobody on the channel and no `recipe=` it is refused, `✗ attachment_failed: nobody is on channel <channel> to read the file: …`. First `POST /v1/channel/space` reports what the channel's file space holds and which agents on it are cloud-granted (with `recipe=`, after that agent's own launch checks); then the files go up in **one streamed upload** (`POST /v1/channel/files`, a manifest line naming each file's name, size and sha256, then the bytes — the CLI never holds a whole file in memory), which the server keeps in `ASHA_HOME/uploads` until the message; then the message is posted naming the upload, and its files are copied into the channel's space as it is. From the CLI an upload goes with that one message and is then removed from `uploads`; one no message named is kept 24 hours. **The path you typed reaches the agents**: the file's name is in the line they read, and an interactive line is posted as typed, so `/Users/you/Clients/acme/plan.pdf what is this?` tells them that folder's name. The upload is refused whole when the daemon finds a file's bytes differ from what the CLI measured (it changed while being sent): `✗ upload to channel <channel>: 400 sha256_mismatch …`, and nothing of it stays in the space. **It is refused whole too when a file holds asha's own control credential or model-server key**, the daemon searching each file's bytes as they pass (a copy of `daemon.json` made outside `ASHA_HOME`, say): `✗ upload to channel lab: 400 holds_asha_secret: daemon-copy.json holds asha's control credential`, exit `1`, no byte of the value copied, nothing logged that names it ([the upload route](../architecture/index.md#apis); the [portal](../portal/index.md#files) uploads the same way). That check does not catch: any other program's secret; asha's values in another form (upper case, base64, split by a line break, compressed, or inside an archive); the dead credential and model-server key of an earlier daemon run (a crash leaves its `model-server.key` behind); agent tokens; a value typed into a message's text or a file's name; a value split across two files. Other refusals, each `✗ upload to channel <channel>: <status> <reason>: <detail>`, exit `1`: `space_bytes` (413: the server keeps at most 20 GB of waiting files and leaves the disk 1 GiB free), `too_many_uploads` (429: a channel holds at most 100 uploads not yet named by a message), `copy_failed`. A file the channel's space then refuses is the message's refusal, `✗ attachment_failed: <name> could not be given to the team: …`, nothing posted: the space over its bounds (`space_entries`, `space_bytes`), held by another upload for 60 s (`space_busy`), or a copy that failed (`copy_timeout`, `copy_failed`, `rollback_failed`). An upload answers within 260 s or fails `✗ upload to channel <channel>: no answer in 260 s`.

**Seeing what was attached.** With [`--verbose`](#verbose), one line per file on stderr: `attached ./notes.txt (120 bytes)` (*until 2026-12-11 it also named the path in the channel's space, which the file now reaches only with its message*). Without it nothing is printed — so a sentence can attach a file you meant only to mention (in an interactive line, a word with a `/` that names an existing file attaches it). Run with `--verbose` to see, or read the daemon log's `files.attached` record, one per file: your user ID, the channel, the agents it reached, and the file's name, size and sha256 — never the path on your Mac or the bytes.

**A cloud-granted agent.** When an agent on the channel, or the recipe being launched, is granted a cloud service, the CLI prints `⚠ <agent> is cloud-granted: files on channel <channel> may leave this machine` before anything is uploaded — always, with or without `--verbose`. A launch of a cloud-granted agent onto a channel whose space already holds files prints the same line. A recipe is cloud-granted when it grants a [module](../architecture/modules.md) that lists a host, or names a hosted model ([what leaves the machine](../architecture/modules.md#memory)). **Every agent on the channel, cloud-granted ones included, receives the `user` field of each message** — by default your login name, converted to fit the user-ID rule — so it can reach a cloud module's vendor (the owner's answer, `user-to-cloud`, 2026-09-27).

**Files an agent returns.** An agent whose recipe selects `reply_with_files` can answer with files from `/channel` ([the tool](../architecture/channel.md#files)). The CLI saves each one as `./asha-files/<channel>/<name>` under the folder `asha` runs in, and prints on stdout, after the reply's text:

```
file: asha-files/lab/summary.txt (812 bytes, sha256 9b1e…)
```

It **never overwrites**: a name already taken — by a file, a folder or a symbolic link — saves as `<name>-2`, `-3`, …, and a link at the name is never followed. The bytes go to a partial file `.asha-partial-<16 hex>`, made new, then checked against the reply's size and sha256 and given its name; a download that ends short, does not match, or stalls 30 s prints `✗ file <name>: <rule>`, exit `1`, and leaves no partial. The folder `asha-files` (and the channel's folder in it) must be a real folder: a symbolic link there is refused. A saved file is mode `0644`. `--watch` and other users never fetch: they see the file's name, size and sha256 only. The CLI fetches each file by `GET /v1/channel/files/<id>`; `DELETE /v1/channel/files/<id>`, with the same control credential, deletes a returned file from its channel's space or saved state (the website's Files tab asks it; the CLI has no command for it) — 200 `{deleted, bytes}`, 404 `not_found`, 409 `busy`, 500 `failed` ([the routes](../architecture/index.md#apis), [a returned file deleted](../architecture/channel.md#files-delete)).

**Binary files** attach and return like any other, byte for byte; an agent's `read_file` answers `not_text` for one, so a model reads text files only. **Erasing a user** ([`--reset-state … user=`](#state)) keeps the files they attached and a persisted channel's file table: files are shared by everyone on the channel.

#### The models' output, as it is generated {#deltas}

With `--verbose` the models' output is printed on stderr as it is generated (`DeltaPrinter` in [commands.ts](../../src/cli/commands.ts); since 2026-09-29, `docs/plans/archive/model-streaming.md`). For a forced tool call, which is every agent turn, the fragments are the raw JSON of the call's arguments — for `reply`, its `text` inside JSON quotes and escapes — while stdout gets the reply itself, whole, as without `--verbose`. A delta line is ended before any other line is printed. The deltas include what no message carries: a model's thinking (for a recipe that turns it on, [thinking](../architecture/models.md#thinking)), and drafts the agent's channel layer refused, such as a message to a handle that is not on the channel.

<p class="pre-label">captured 2026-09-29 at <code>aa03619</code> (log (<code>evals/probes/model-streaming-2026-09-29/guide-capture-aa03619.log.txt</code>)); stderr, the login name shown as <code>you</code></p>

```
› you → hewo-1 on duo: Please ask hewo-2 to say Hello World.
› hewo-1 send_message: {"to": "hewo-2", "text": "Say: Hello World"}
› hewo-1: ok
› internal hewo-1 → hewo-2: Say: Hello World
› hewo-2 reply: {"text": "Hello World"}
› hewo-2: ok
› output hewo-2 → you:
```

> [!WARNING] When no agent answers, the command still fails
> Every case exits `1` (`ConversationTracker` in [commands.ts](../../src/cli/commands.ts)):
> - **Normally** the harness posts an `output` from `asha` (`HARNESS_HANDLE`) saying what each agent did, or `No agent on channel "<channel>" received this, so nobody could answer it.`, printed on stdout like a reply, with no `✗` line.
> - **With no reply at all**, not even the harness's: `✗ the conversation ended with no reply at all, not even the harness's: `, then each agent that left (`<handle> left the channel (<detail>); `), then `a defect in the daemon; see its log`, or `the daemon runs a different build than this asha (see asha --status)` when it does.

**Exit** `0` when an agent replied; `1` on the no-answer reply, an `error` event, a non-2xx answer (`✗ the daemon rejected the message: HTTP <status>: <body>`), early close (`✗ the daemon closed the conversation before it settled; see its log`, followed by the socket's reason in parentheses when the daemon stopped mid-stream), 60 s of silence (`✗ no word from the daemon for 60000 ms; see its log`), or no daemon; `2` malformed.

<p class="pre-label">examples, from the <a href="guide.md">guide</a>'s captured runs</p>

```
./asha recipe=hello-world message="Please say: Hello World."      # bring hewo online, ask everyone
./asha user=alice to=hewo-1 message="Please say: Hello World."    # as alice, one agent
./asha to=hewo-1 channel=duo message="Please ask hewo-2 to say Hello World."
reply=$(./asha message="Please say: Hello World.")                 # just the answer
./asha --verbose message="Please say: Hello World."               # and how it got there
```

### `--launch` <span class="badge built">built</span> {#launch}

```
./asha --launch recipe=<recipe> [channel=<channel>] [--verbose]
./asha --launch team=<team> [channel=<channel>] [--verbose]
```

`launch` sends `POST /v1/agents` with `{recipe, channel}` or `{team, channel}` (default `main`), streaming `LaunchEvent`s. **A recipe:** to `launched` or `error`; it always starts a *new* agent (`hewo-1`, then `hewo-2`). Progress, with `--verbose`: `› image: asha-image-default-image current`, `› hewo-2: Hi`. **A team** (`teams/<team>/`, [team](../architecture/recipes.md#team); or a team pack's, named by the pack's id, `team=image_generation` — [team packs](../architecture/modules.md#packs)): every member in `team.json`'s order, each under its own name, printing each handle on stdout as it comes online, to `team_launched` or `error`. Progress per member, with `--verbose`: `› member supervisor (recipe supervisor)`, then its phases and its `Hi`. Every member's recipe and documents are checked before any container starts, and a member that fails to come online stops the members already started; the error names the member and why, for example `✗ internal: team crew: member "helper" did not start: …/helper.json: document "gone.md" does not exist in the recipe's folder`. A pack in this repository's `modules/` needs no install by hand: the daemon's start installs the repository's own modules (`--server`'s boot and every command's daemon auto-start alike; [below](#server)), in two stages — first every module but the host packs (their environment images among them), then the host packs, each building its venv on the Mac and downloading its models ([modules](../architecture/modules.md#install)). A launch waits for the first stage always, and for the second only when a member's recipe grants a host pack's command, its progress among the launch's events (`› modules: module suite_image_generation: not installed; installing the repository's copy`, `› modules: › python images: venv found at …`). A member granted a command whose module is not ready — its install failed, colima down, a host pack not current — is refused `module_refused`, naming `path=modules/<id>` and carrying the install's failure.

**A model's engine and a large download** (`docs/plans/archive/model-builds.md` R13, R17, since 2026-11-26). A model whose catalogue entry names an engine has an `engine` phase between `model` and `model_server`: `› engine: <id> found`, or, when it must be built on this machine, `› engine: <id>: building; the last build here took <s> s` (or `…; no build yet on this machine`) before the build and `› engine: <id> built in <s> s` after it. A download of 20 GiB or more adds `model` lines before the model is cached: `› model: <id>: downloading <total> GiB in <n> files; <free> GiB free; about <h> h <m> min` (or `no estimate yet`), then `› model: <id>: <done> of <total> GiB` at each whole GiB.

**Licences** (`docs/plans/archive/licence-agreement.md` R3, R6): a launch whose models or pack notice this home has not agreed to is refused before anything starts, the `error` event `licences_not_agreed` carrying what to agree to. At a terminal, `launch` shows it on stderr and asks for the typed word `yes`, posts the yes (`POST /v1/licences`) and launches again once; `--accept-all-licenses` agrees without asking; with neither it fails `✗ licences not agreed: run this at a terminal to agree, or add --accept-all-licenses.` The portal asks in its dialog instead. A message, `--run-workflow` and each line of `--interactive` do the same. To agree without launching anything, [`asha --accept-all-licenses`](#accept-all-licenses) by itself.

**Exit** `0` launched (every member, for a team); `1` on an `error` event, a non-2xx answer (`✗ the daemon refused the launch: HTTP …`), early close before `launched` (or `team_launched`), 60 s of silence, or no daemon; `2` without exactly one of `recipe=` and `team=`, or with extras.

<p class="pre-label">example, from the <a href="guide.md#two-agents">guide</a></p>

```
./asha --launch recipe=hello-world channel=duo     # stdout: hewo-1
./asha --launch recipe=hello-world channel=duo     # stdout: hewo-2
```

A team launch's real output (the agent suite's `p01-delegation` launch at `7706e6a`, 2026-09-29; the daemon's log path elided):

```text
$ ./asha --verbose --launch team=delegation
› started the asha daemon (pid 71630); log: <home>/logs/server.log
› member lead (recipe lead)
› container_runtime: ready
› model: qwen3-8b-q4_k_m cached
› model_server: qwen3-8b-q4_k_m serving
› image: asha-image-default-image current
› lead-1: Hi
› member greeter (recipe greeter)
› container_runtime: ready
› model: qwen3-8b-q4_k_m cached
› model_server: qwen3-8b-q4_k_m serving
› image: asha-image-default-image current
› greeter-1: Hi
lead-1
greeter-1
```

The handles are stdout; without `--verbose` only they are printed.

**Resuming** (`docs/plans/archive/agent-persistence.md` R8, R9): a launch of a persisted identity restores its saved state first, and with `--verbose` prints `› <handle> resumed from state saved <savedAt>`. If the previous run ended with users' messages to it not yet saved (a crash, or a stop whose ack wait ran out), or with a conversation still waiting on another agent (a call open when the daemon stopped; its message command then printed `No agent could answer this: …`, D62), the launch re-sends each user's `input` once, to that agent alone, in a new conversation marked `redelivered` — framed for the agent with the line `This message was sent before the harness restarted; some of its work may already be done.` (`RETRY_LINE`). To a daemon of its own build the CLI asks to follow them (`followResent: true`): after `launched` (or `team_launched`) it stays attached, prints `› resuming your message from <savedAt>` on stderr for each — always, with or without `--verbose` — and each re-sent reply on stdout after the handle, the models' output only with `--verbose`, and exits `0` at the stream's end once every re-sent conversation has settled; `1` on an `error` event, a cut stream or 60 s of silence. A daemon of another build is not asked, and the launch returns at `launched` as before; the re-sent replies still reach `--watch`. A re-send is delivered at least once: what the interrupted turn did outside the agent's own saved state may be done twice — messages it posted to other agents, blackboard notes, files in `/channel`, model calls, and cloud tool calls such as web searches on the shared Tavily key, which count toward its monthly limit (agent-persistence R9 (g); the agent is told it is a retry). *Corrected 2026-09-29 by the completion review: this listed only a posted message and a file outside `/workspace`.* A team launch (`--launch team=`) follows its members' re-sends the same way: they are released once every member is online, after `team_launched`. The real-model runs of this are [P20](../patterns/p20-resume.md)'s: a conversation waiting on a call at a stop (p20-a) and a long-running tasker killed mid-task (p20-b), green in three recorded runs at `56b92e0`, `0c79534` and `87cdd35` and one under its bound at `b0a4ea3` (2026-10-03; p20-b also at `2d94dc1`, `802b78d` and `5e8f1e3`, 2026-09-29, in its one-member team before).

### `--run-workflow` <span class="badge built">built</span> {#run-workflow}

```
./asha --run-workflow name=<name> [user=<id>] [--verbose]
```

Runs one [workflow](../architecture/workflows.md) — an *agent* workflow, a folder `workflows/<name>/` naming a team, the member to address and a prompt; not the `sdlc/` review workflows or `.github/workflows/`. It reads the daemon's [`GET /v1/workflows?all=1`](../architecture/workflows.md#listing) (so the gate's own workflow can be named; a plain listing leaves it out), makes the run's own channel, `<name>-` and four random bytes in hex, and prints `workflow <name>: team <team> on channel <channel>`; then it launches the team there exactly as [`--launch team=`](#launch) does, sends the prompt to the workflow's member as you (`user=`, else your login name's default, as a [message](#message) does) — its reply on stdout, its files saved under `./asha-files/<channel>/` — and stops the channel exactly as [`--stop channel=`](#stop) does, printing its lines. A workflow that says `"end": "stay"` leaves its team online instead, and so does a run whose team asked you a question, so that you can answer it with the command the message printed: either way the last line is `its agents stay online on channel <channel>; asha --stop channel=<channel> ends them` (with ` to hear your answer` when it asked). A launch that fails is followed by the stop, which then says nothing if no agent is left; Ctrl-C (or SIGTERM, SIGHUP) during the launch or the message prints `✗ workflow <name> interrupted: stopping its team on channel <channel>`, stops it and exits 130. A pack the repository ships needs no install by hand: the daemon's start installs it, a host pack (one with a Python environment on the Mac, such as `image_generation`) after the others ([modules](../architecture/modules.md#install)). While that install runs, the run goes on: it prints `› workflow <name>: team <team>: its pack <id> is being installed: …; its launch waits for the install (--verbose shows its progress)` on stderr, always, and its launch waits for the install, printing the install's progress with `--verbose` as `--launch` does (`› modules: › python …`, `› modules: › model …`). If the pack is not installed, or its install failed, the listing names that problem and the run refuses it (`✗ workflow <name> cannot run: team <team>: its pack <id> could not be installed: …`, exit `1`). *Corrected 2026-11-05 (host-pack-auto-install R6 amended): a run during the install was refused, `✗ … is being installed …`, exit `1`.* A pack from outside the repository is installed with [`--install-module`](#modules) first.

**Exit** the launch's when it fails (nothing is sent); else the message's when it is not `0`; else the stop's. `1` for a name the daemon does not list (`✗ no workflow named <name>: the daemon lists …`) or lists with a problem (`✗ workflow <name> cannot run: …`), or a listing with no answer within the stream idle bound, 60 s (`✗ the workflows listing: no answer in 60000 ms`); `2` without `name=`, or with any key but `name=` and `user=`, and with a `user=` that is not a user ID (`✗ <why>`, as [`--portal`](#portal) says it; checked before the listing is read, so nothing is sent); `130` interrupted.

```
./asha --run-workflow name=image-generation-fx user=alice
# stdout: workflow image-generation-fx: team suite_image_generation on channel image-generation-fx-3f09a1c2, the members' handles, the director's reply, file: asha-files/image-generation-fx-3f09a1c2/b1.png (…), then stopped director-1, …
```

### `--watch` <span class="badge built">built</span> {#watch}

```
./asha --watch [channel=<channel>] [--verbose]
```

`watch` opens `GET /v1/channel?name=<channel>` (default `main`) and prints every `WatchEvent` until Ctrl-C, after `› watching channel "duo" (agents: hewo-1, hewo-2); Ctrl-C to stop` (or `no agents yet`) with `--verbose`. Lines come from `formatWatchEvent`; `→ all agents` means everyone. With `--verbose`, every conversation's model output is printed on stderr as it is generated, as for a message ([deltas](#deltas)); stdout is the same with or without it.

```
01:27:10Z [413e38ac] internal hewo-1 → hewo-2: Say Hello World   # UTC time, conversation id (8 chars), kind, from → to, text
01:27:11Z [413e38ac] status hewo-2: ok                          # a status in a conversation
HH:MM:SSZ [--------] status hewo-1: Hi                          # a status about the agent itself (format, not a capture)
HH:MM:SSZ [--------] status worker-1: system failure — offline   # the harness's: it went offline unasked
HH:MM:SSZ [--------] status lead-1: launching a new helper agent # the harness's: a launch from its grant began
+ <handle> joined the channel
- <handle> left the channel: <detail>
HH:MM:SSZ [c0123456] tool artist-1 → generate (prompt "a red fox", aspect square)   # a module tool call begun
HH:MM:SSZ [c0123456] tool artist-1 → generate (pipeline hidream-i1-fast) · about 48 s   # a laddered one: its rung's time on this host
HH:MM:SSZ [c0123456] tool artist-1 → generate (pipeline z-image) · first run here, no estimate yet   # a rung not yet run here
HH:MM:SSZ [c0123456] tool artist-1 → generate step 3 of 16 · about 42 s left          # its progress, at most one a second
HH:MM:SSZ [c0123456] tool artist-1 → generate done in 173 s                           # … and ended
HH:MM:SSZ [c0123456] tool critic-1 → judge failed (timeout) after 2.4 s
```

**Tool calls** (*since 2026-11-05, `docs/plans/archive/portal-agent-activity.md` R3–R5*): every module tool call and plugin command the daemon makes for an agent prints a `tool` line when it begins — its arguments summarised: each `<key> <value>`, a string cut to 80 characters (quoted unless one word), a key naming a secret `(hidden)`, at most 200 characters, nothing for a consequential call — and one when it ends, its duration to a tenth of a second below 10 s and in whole seconds from there, or its failure's reason. A laddered command's begun line ends ` · about <s> s`, the chosen rung's time on this host — the median of its last (up to 5) ok calls here — or ` · first run here, no estimate yet` for a rung that has not yet run here, never the studio's benchmark (*since 2026-11-05, `docs/plans/archive/image-generation.md` R26*), and while it runs each of its host server's step lines prints `step <i> of <n> · about <s> s left`, at most one a second — `<s>` the daemon's time left, rounded: the time since the first step ÷ the steps since × the steps left, never counting the load before it; at the first step the estimate's share of the steps left, or with no estimate the step alone (*since 2026-11-05, `docs/plans/archive/image-generation.md` R25*); a rung whose pipeline reports no steps prints none. The SDK's own tools, run in the agent's container, print none.

Some statuses are the harness's, posted as the agent's (*since 2026-10-16, `docs/plans/archive/demo-scene-refresh.md` R6, R14, R16*): `system failure — offline` when an online agent goes with no stop asked of it — from its stream's close or its exit, whichever comes first, before it is restarted or leaves, and with no exit code, which the daemon's log keeps (`agent.exited_unexpectedly`); a launcher's `launching a new <recipe> agent`, then `could not launch a <recipe> agent: <reason>` if the launch fails while the launcher is on the channel and not down for its restart — never for a stop, the daemon's or the channel's; and an agent's restart, told the same way: `restarting (<n> of <max> within <s> s)`, `restart <n> failed: <why>` (<why> one of: its container exited before coming online, it did not come online in time, its container failed before coming online, or it could not be started) and `restart limit reached (<n> within <s> s): removed` — or `restart limit reached (the message it held sent again <k> times): removed` when the re-sends are the limit — n counting the restarts begun within the window, and `sent again the message it held` once it is back. `/watch on` prints them the same way. A message a launch re-sent from before a restart ends with ` (resent from before the restart)` (`formatWatchEvent`). A reply with files is followed by one line per file, its metadata only — the watch fetches nothing ([files](#files)):

```
01:27:12Z [413e38ac] output hewo-1 → alice: Here is the summary.
  file summary.txt (812 bytes, sha256 9b1e…)
```

**Exit** `0` on SIGINT (Ctrl-C), SIGTERM or SIGHUP; `1` when the daemon ends the watch with an error (`✗ slow_reader: …`, when the watcher fell more than 1 MiB behind), when it closes the stream (`✗ the daemon closed the channel stream`, followed by the socket's reason in parentheses when the daemon stopped mid-stream), 60 s of silence, a non-2xx answer (`✗ the daemon refused the watch: HTTP …`, e.g. HTTP 400 for a bad channel name), or no daemon; `2` on any argument but `channel=`.

### `--interactive` <span class="badge built">built</span> {#interactive}

```
./asha --interactive [user=<id>] [recipe=<recipe>] [channel=<channel>] [to=<handle>] [--verbose]
```

A session on one channel (default `main`): each line you type, ending with Return, is posted as one message, exactly as `message=<line>` would be, and its replies are printed; then the next line is read. `interactive` in [src/cli/interactive.ts](../../src/cli/interactive.ts) runs it, reusing `converse` for every message.

- **Lines.** One message per line, so a pasted block of three lines is three messages. The line is text as typed: `key=value` inside it is text. A blank or all-whitespace line is skipped. Piped input works the same (`printf 'a\nb\n' | ./asha --interactive user=bob`); a last line without a newline is a message too.
- **A path in a line attaches its file** ([files](#files); `lineAttachments` in [src/cli/attach.ts](../../src/cli/attach.ts)). The line is split into words at spaces and tabs; a backslash makes the next character literal (`my\ file.txt`), and a word that starts with a quote and ends with the same quote is one word, the quotes removed (`'my file.txt'`) — as a path dragged in from Finder is typed. **Only a word that contains `/` or starts with `~/` is tried**, so a file in the current folder is `./notes.txt`: a bare `notes.txt` stays text and attaches nothing. Punctuation after or before a path is tried off it too (`./notes.txt?` attaches `./notes.txt`). `~/` is your home folder. A word that names nothing, or a folder, stays text silently — a word holding a NUL character, or past the system's length limit for a path, names nothing. A word that names a file that cannot be attached — the deny list, a hard link, over the bound, an eleventh file — stays text, prints `⚠ not attached <path>: <rule>` always, and the message is sent without it. At most 10 files a line. The line is posted as typed, path and all. `file=` is refused for a session (`✗ file= is for a single message: in --interactive, a path in a line attaches its file`, exit `2`).
- **Returned files** are saved as for a single message, each `file:` line printed after its reply; with `/watch on`, after the view has printed the reply.
- **Every message** carries the session's `user=`, `to=` (else everyone) and `recipe=`, so the first message brings the recipe's agent online and a later one brings it back after a daemon restart; nothing is launched before the first line. Each message finds or starts the daemon afresh from `daemon.json`, as a single command does.
- **One at a time.** The next line is read once no agent is still working on the message before; lines typed meanwhile wait in the input and are handled in order. Each message keeps the single command's 60 s stream-silence bound; the prompt itself waits for as long as you like.
- **Failures don't end it.** A message that fails prints its `✗` line and the session goes on; the exit code at the end is then `1`.
- **The prompt** `asha> ` is printed on stderr before each line is read, only when input is a terminal. The terminal keeps its own line editing (Backspace, Ctrl-U); there is no history.
- **Who speaks.** Every message comes from one user: the typed `user=`, or else your login name, converted and checked once before the first prompt exactly as for a [single message](#message) — a changed name is announced once, a name that still breaks the rule ends the session before the prompt, exit `1`. *(Until 2026-09-29 a session without `user=` was refused, while the login-name default was not built.)*

**Commands** — a line whose first word is `/` followed only by letters, and is not an existing file or directory (so a line starting `/tmp` or a dragged-in `/Users/me/report.pdf` is a message):

| Command | Does |
|---|---|
| `/quit` | Ends the session once the lines before it are done; nothing after it is read. |
| `/watch on` | Switches stdout to the whole channel, printed as [`--watch`](#watch) prints it, with `» reply from <handle>:` before each reply to you; prints `watching the channel` on stderr. It returns once the daemon watches the channel, and a message is done only once the view has printed its replies — waiting at most 60 s (the stream-silence bound), after which a reply the view has not shown is printed from the conversation after `⚠ the channel view did not show this reply within 60000 ms; printed from the conversation:`. The view keeps printing between messages, while the prompt waits. With `--verbose`, the view prints the models' output ([deltas](#deltas)) and the conversation prints none, so each fragment appears once. |
| `/watch off` | Back to only your replies; prints `replies only`. |
| anything else | `unknown command /<word>; type /quit to leave` on stderr; nothing posted; the session goes on and exits `1`. `/watch` with any argument but `on` or `off` is one. |

If the channel view's stream is cut (the daemon stops, or 60 s of silence), the session prints the `✗` line [`--watch`](#watch) would, turns the view off, counts a failure, and goes on; a reply to the message in flight that the view had not shown is printed from the conversation, so none is lost. It does not reconnect — type `/watch on` again.

If reading your input fails (the terminal went away), the session prints `✗ reading your input failed: <reason>` and exits `1`.

**Leaving.** `/quit`, or the end of input (Ctrl-D at the start of a line, or the end of piped input) once every line read is done: exit `0`, or `1` if any message or command failed. **Ctrl-C** ends the session at once with exit `130`: a message still being worked on is abandoned — the CLI hangs up its stream, the agents keep working, and their reply is lost. The terminal's mode is never changed, so nothing needs restoring. (`--watch`, by contrast, exits `0` on Ctrl-C, because that is how a watch ends.)

With `--verbose`, each message's progress is printed as for a single message, its `posted` line naming your user ID.

### `--start` <span class="badge built">built</span> {#start}

```
asha --start
```

Starts the daemon in the background if it is not running, and opens nothing, so it ends an update on success at a terminal with no browser — over SSH or on a headless server — where [`--portal`](#portal) would start the daemon and then fail on the browser (`docs/plans/archive/idle-shutdown.md` R8, 2026-12-06). It finds or starts the daemon exactly as a message does ([finding and starting the daemon](#daemon)): a daemon stopping is waited out, the repository's modules are ensured before a start, the start is said with `--verbose`, and it waits for the new daemon up to 20 s. Then it prints one line naming the daemon its health reports. After an update: `asha --stop`, `brew upgrade asha` (or a rebuild), `asha --start`. With [the service](#service) installed it does none of that: launchd starts the daemon, an administrator password is asked for when it is stopped, and the wait is up to 30 s.

| Outcome | Output | Exit |
|---|---|---|
| Already running, or started | `asha is running (pid <pid>, version <version>)` on stdout; the [`⚠` build warning](#status) on stderr when it runs another build | `0` |
| The started daemon exited | `✗ the daemon exited during startup; see <home>/logs/server.log` | `1` |
| No answer within 20 s | `✗ the daemon did not answer within 20000 ms; see <home>/logs/server.log` | `1` |
| A `daemon.json` that cannot be read, a credential refused, a daemon from before credentials, a stop that did not end | the line [finding the daemon](#daemon) gives; nothing started | `1` |
| Any argument | `--start takes nothing` and the usage | `2` |

### Starting with the Mac: `--install-service`, `--uninstall-service`, `--restart` <span class="badge built">built</span> {#service}

Optional, and macOS only (`docs/plans/archive/persistent-macos.md`, 2026-12-11; [src/cli/service.ts](../../src/cli/service.ts)). `asha --install-service` has macOS's launchd start the daemon whenever the Mac starts, with no one logged in, and again whenever it fails. Nothing else installs it.

```
asha --install-service     # on: asks for an administrator password, starts the daemon, waits for it
asha --status              # running: …, kept running by launchd (ai.simplyautonomous.asha.<id>)
asha --restart             # after brew upgrade asha: the new version, no password
asha --uninstall-service   # off: stops the daemon, asks for the password, removes the job
```

| Command | Outcome | Output | Exit |
|---|---|---|---|
| `--install-service` | Installed | `asha is running (pid <pid>, version <version>), and starts when this Mac starts (<job>)`, then a line on FileVault and how to turn it off | `0` |
| | Already installed and running | `asha already starts when this Mac starts (<job>); it is running (pid <pid>)`; no password asked. Installed from a terminal with another `PATH`, folder or asha, first `⚠ it was installed with another PATH, folder or asha than this terminal has; to use these: asha --stop, then asha --install-service` | `0` |
| | A daemon the service did not start is running | `✗ asha is running (pid <pid>); run asha --stop, then asha --install-service` | `1` |
| | asha, its data or its models in Documents, Desktop, Downloads, iCloud Drive or on another volume, where macOS lets no background program in at boot | `✗ asha is <path>, and macOS keeps background programs out of <folder>; move it elsewhere first` | `1` |
| | Run as root; no Homebrew on `PATH`; launchd not answering | one `✗` line; nothing changed | `1` |
| | A step failed, a refused password among them | `✗ could not <step>: <why>`, logged `service.step_failed`; a first install leaves nothing behind | `1` |
| | Installed, no answer within 30 s | `✗ the asha service (<job>) did not answer within 30000 ms; see asha --status` | `1` |
| `--uninstall-service` | Removed | `stopped (pid <pid>)`, then `asha no longer starts when this Mac starts (<job> removed); asha --start starts it by hand` | `0` |
| | Not installed | `the asha service is not installed` | `0` |
| | A step failed | `✗ could not <step>: <why>`, then `✗ the asha service is still installed, and stopped; run asha --uninstall-service again, or asha --start` | `1` |
| `--restart` | Restarted | `restarted: pid <old> → pid <new>, version <version>` | `0` |
| | No service, no daemon, one stopping, or one the service did not start | one `✗` line naming the command that applies; nothing signalled | `1` |
| any | An argument | `<flag> takes nothing; see asha --help` | `2` |

**What the service has.** The installing command's `PATH`, `ASHA_HOME`, and `ASHA_MODELS_DIR` if it was set; nothing else of the terminal's environment. A setting it reads and the service will not have is named: `⚠ set in this terminal, and not for the service: HTTPS_PROXY`.

**With the service installed**, every other command behaves as follows:

- `--stop` stops the daemon and it stays stopped: `it stays stopped until asha --start, or until this Mac restarts`. If launchd is about to start one, `--stop` says `⚠ launchd is starting asha; waiting for it, to stop it`, and waits for it up to 90 s.
- `--start` has launchd start it, asking for the password. It is the only other command that does.
- A message, `--launch` and the rest never start a daemon of their own: they wait up to 30 s for one launchd is starting, or say `✗ the asha service is stopped; start it with asha --start`, exit `1`.
- `--status` with none running prints `not running`, then what launchd says of the job and how to start it, exit `1`.
- **A crash loop ends by itself.** launchd starts a failed daemon again after 10 s; the sixth start within 5 minutes starts nothing, logs `daemon.restart_intensity_exceeded` at error, and launchd leaves it off. `--status` then says `it stopped trying after 6 starts in 5 minutes; see <home>/logs/server.log`. The next boot, or `--start`, tries again.

One job per home: two homes on one Mac, each with the service, are two jobs.

### `--status` <span class="badge built">built</span> {#status}

`status` never starts a daemon: daemon and agent lines, exit `0`; `stopping (pid <pid>)`, exit `1`, while a daemon of this home is stopping (it takes no new work; since 2026-10-03, `docs/plans/archive/debt-paydown.md` R16, [finding the daemon](#daemon)); or `not running`, exit `1`. With [the service](#service) installed, the `running:` line ends `, kept running by launchd (<job>)` when launchd started the daemon, and `not running` is followed by what launchd says of it.

<p class="pre-label">captured 2026-09-27 (recaptured after the wording changed to plain <code>asha</code>), with a daemon started before the latest rebuild</p>

```
$ ./asha --status
⚠ the running daemon (pid 29364, started 2026-09-27T03:00:36.065Z) runs a different build (73c27b89b36e) than this asha (ccfef73911fe), and so do its agents. Run asha --stop to use this build.
running: pid 29364, port 49992, version 0.1.0, build 73c27b89b36e, started 2026-09-27T03:00:36.065Z
  hewo-1  channel=main recipe=hello-world image=default-image
```

The `⚠` line (stderr) appears only when the builds differ; for a daemon launchd started it names `asha --restart` instead.

An agent granted a cloud module or a hosted model shows ` cloud=<module>,<module>/<model>` at the end of its line, the vendors it may send data to; and each enabled metered module adds a line `  <module> spend <day>/<cap> today, <month>/<cap> this month (UTC), USD` from the [meter](../architecture/modules.md#cost), the amounts in USD as the meter holds them.

### Jobs and resources: `--cancel-job`, `--resources` <span class="badge built">built</span> {#jobs}

Neither starts a daemon. `asha --cancel-job id=<job id>` stops any channel's job through the control route, as its bound stops it, and prints `job <id> <state>` as the stop left it; a job that has ended is printed as it is, nothing changed. An unknown job is one `✗ job <id>: <detail>` line, exit `1`; a missing or malformed `id=` is the usage line, exit `2`. `asha --resources` prints the scheduler's view: the last reading's free memory and its terms, each holder, each foreign claim, the GPU's holder and each job not discarded, every GiB rounded down to one decimal. On a test fixture, not a capture:

```
free 22.8 GiB (accounting 22.8, measured 141.5)
  machine 512 GiB, the system's 4, colima 64, other colima VMs 0
  holders
    model qwen3.8-27b-q8_0 41.0 GiB idle
    job 9f3c2a7b1d4e5f60 354.0 GiB in use
  foreign
    owner-deepseek 25.1 GiB
  measured: wired 44.1, anonymous 33.8, compressor 0.4
gpu job 9f3c2a7b1d4e5f60 (model_training/train)
jobs
  9f3c2a7b1d4e5f60 training train running attempt 1 step 40 of 150
```

With no daemon either is one `✗` line, exit `1`.

`asha --set-tenant name=<name> path=<absolute executable path> claimGiB=<n>` tells asha of a server on this machine that is not asha's: while a process of that executable runs, the scheduler counts it at `claimGiB` GiB at least (1 to 1024; at most 16 tenants), named so in `--resources` and in every refusal's detail ([Models](../architecture/models.md#admission)). It prints `tenant <name> declared: <path>, <n> GiB while it runs`; `asha --unset-tenant name=<name>` prints `tenant <name> removed`, and one not declared is `✗ no tenant <name> is declared`, exit `1`. Neither needs a daemon; a missing word is the usage line, exit `2`.

### `--create-vm` <span class="badge built">built</span> {#create-vm}

`asha --create-vm cpus=<n> memory=<GiB> disk=<GiB>` creates asha's own colima VM, the profile `asha` ([asha's own VM](../architecture/index.md#asha-vm)), at sizes you choose, by running exactly the create command (`colima start --profile asha --cpus … --memory … --disk … --runtime docker --vm-type vz --mount-type virtiofs --mount none --vz-rosetta=false --activate=false --ssh-config=false`, bounded at 600,000 ms) and printing `asha's VM is created: cpus <n>, memory <GiB> GiB, disk <GiB> GiB`, exit `0`. It starts no daemon and is **not needed**: the daemon's first start on a machine creates the VM at the sizes its rule gives (4 CPUs, 9 GiB, 100 GiB today), and this is for an owner who wants others. Each of the three words is required once and a whole number: `cpus` from 1 to the machine's CPU count, `memory` from 9 to the machine's memory less 4, `disk` from 100 to 2,000; anything else is `<key> must be a whole number from <lo> to <hi>` (or `unrecognized argument:`, or `<key>= given twice`) and the usage line, exit `2`, with nothing run. When `colima list --json` already names `asha` it is `✗ asha's VM already exists: cpus <n>, memory <GiB> GiB, disk <GiB> GiB; delete it with "colima delete --profile asha" to make it again`, exit `1`, and no `colima start` is run: asha never deletes a VM, and resizes one only by [`--resize-vm`](#resize-vm). A listing or a create that fails, passes its bound or does not parse, or no `colima` on `PATH`, is one `✗` line, exit `1`.


### `--resize-vm` <span class="badge built">built</span> {#resize-vm}

`asha --resize-vm cpus=<n> memoryGiB=<n>` stops asha's own VM, the profile `asha`, and starts it again at these CPUs and memory, keeping its disk (asha-vm R19; the owner, 2026-11-28). `cpus` runs from 1 to the machine's CPU count and `memoryGiB` from 9 to the machine's memory less 4; anything else is the range or `unrecognized argument:` and the usage line, exit `2`, with nothing run. It is refused, running nothing, while an asha daemon of this home runs or is stopping (`asha --stop` first); and, after `colima list --json`, when asha's VM does not exist or a container runs in it (`✗ <n> containers run in asha's VM (<ids>); stop what runs them first; nothing changed`), exit `1`. A VM already at the sizes prints `asha's VM is already cpus <n>, memory <GiB> GiB; nothing changed`, exit `0`. Otherwise it runs `colima stop --profile asha` (when the VM runs, bounded at 300,000 ms) and `colima start --profile asha --cpus <n> --memory <GiB> --mount none --activate=false --ssh-config=false` (600,000 ms), reads the listing again and prints `asha's VM is resized: cpus <a> to <b>, memory <a> to <b> GiB, its disk of <GiB> GiB kept`, exit `0`. When the start fails it says colima's output, stops the VM again and starts it at the old sizes, saying whether that worked, exit `1`; a listing after the start that does not show the new CPUs and memory and the old disk is `✗ asha's VM lists … after the resize, not …`, exit `1`. Each step is logged (`vm.resize_started`, `vm.resized`, `vm.resize_failed`, `vm.resize_restored`, `vm.resize_restore_failed`, `vm.resize_unverified`). The daemon then warns `vm.size_differs` at each start, the sizes being the owner's, not its rule's.
### Coding folders: `--set-folder`, `--unset-folder` <span class="badge built">built</span> {#folders}

A folder agent works on one git repository of yours, which you name on this machine, never in a message. That agent is the [coding agent](../architecture/coding-agent.md) (`recipe=coding`), or a team's one member whose image says `"folder": true`, such as `team=coding_docs`. Neither command starts a daemon. Each reads the tree's definitions and writes `ASHA_HOME/folders.json`, mode `0600`, under its lock, which it waits up to 10 s for (`src/cli/folders.ts`).

- **`asha --set-folder recipe=<id>|team=<id> path=<path>`** stores the folder's real path, a relative `path=` read from where you run it. It prints `folder of recipe <id> set: <path>` (or `team`), exit `0`; setting it again replaces the first. It is refused, one `✗` line naming the rule, exit `1`, with nothing stored:
  - a recipe or team the tree does not define;
  - a recipe whose image does not say `"folder": true`, or whose model, or a rung of whose ladder, is not a catalogue chat model served locally;
  - a team without exactly one folder member;
  - a path that is not there, or is reached through a symbolic link;
  - a path not inside your home folder (a test folder named `asha-coding-test-*` directly inside the real `os.tmpdir()` excepted);
  - your home folder itself, or a path inside a dot-folder of it or `~/Library`;
  - a credential folder;
  - a path that is, holds or lies inside the folder asha runs from, `ASHA_HOME`, another recipe's or team's folder, any team's data folder, or any recipe's or team's root.

  It then runs your git on the folder, as asha always does (the [invocation](../architecture/coding-agent.md#folder)). A folder that is not the top of a git work tree is a security violation: `✗ not a git repository: access denied`, logged at error. A subfolder of a repository is refused the same way. So is a machine with no git (`✗ git is not installed on this machine`) or one older than 2.32. A missing or second `recipe=`, `team=` or `path=`, both of `recipe=` and `team=`, or another word, is the usage line, exit `2`.
- **`asha --unset-folder recipe=<id>|team=<id>`** removes that folder alone: `folder of recipe <id> removed`, exit `0`. One with none set is `✗ recipe <id> has no folder set`, exit `1`. Your repository itself is never touched.

**At launch** ([`--launch`](#launch)), before any model or container starts, the launch is refused, `✗ module_refused: <recipe file>: <reason>`, in these cases:
- no folder is set: `recipe <id> has no folder: set one with asha --set-folder recipe=<id> path=<path>`;
- the checks above, run again on the definitions as they are now, refuse it;
- the [preflight](../architecture/coding-agent.md#preflight) refuses the repository. It must be on a branch with a commit, with nothing changed, staged or untracked, no merge or rebase in progress, not shallow, no submodules or LFS, and at most 100,000 entries. Its `.git/config` may hold only the settings the preflight lists: `✗ … the repository's setting <key> may run a program; remove it to give asha this folder`;
- another launch holds the folder: `the folder <path> is held by the launch recipe <id> on channel <channel>`. The folder is held until the first launch's agent is gone.

A `--set-folder` while an agent runs takes effect at its next launch.

**What a message does to your branch.** Each message is one task on a clone of your checked-out branch. When it ends, the agent's reply carries opencode's last text and then the outcome:
- **Fast-forwarded:** `Fast-forwarded the branch from <base> to <tip> (<n> commits).` (`commits` even when `<n>` is 1), then ``Review these commits before you run anything in the folder; `git reset --keep <base>` undoes them.``
- **Nothing to deliver:** `Nothing to deliver: the task left no commit.`
- **Kept:** the commits stay outside your repository, as `ASHA_HOME/folder-results/<recipe>/<delivery id>/result.bundle`; a coding team's run keeps them as `ASHA_HOME/coding-team-runs/<run id>/result.bundle`, beside its record (`record/`, with `report.html`). The reply lists any flagged path first, after `Read these before you apply it: another program may run them:`. Then come `Kept outside the repository: <reason>.`, `The result: <path>` and `Next step: <command>`. asha never runs that command; you do, in the folder, once you have read the commits. The 20 newest results per recipe are kept; older ones are removed. A coding team's run folder that holds a `result.bundle` is never removed by asha (it is yours to delete); of the others, the 20 newest finished records are kept.

| Why the work was kept | What to do |
|---|---|
| `not accepted: opencode exited <code>` or `not accepted: opencode ran past its bound`; `a flagged path`; `the fast-forward failed`; `the copy-out ran past its bound` | Read the commits (and every flagged path), then `git pull --ff-only <path> <branch>` |
| `the branch has moved on since the task began` | `git pull --no-rebase <path> <branch>`, which merges |
| `another branch is checked out` | `git switch <branch>`, then `git pull --ff-only <path> <branch>` |
| `changed or untracked files in the folder: <paths>`, or `a file where the task adds one: <paths>` | Commit or move those paths away first, then `git pull --ff-only <path> <branch>` |
| `a setting R11's check 8 refuses was added meanwhile: <key>` | Remove that setting first, then `git pull --ff-only <path> <branch>` |
| `the fast-forward was interrupted` | `git status`, then `git stash push --include-untracked` to set the partly written files aside, losing nothing, then `git pull --ff-only <path> <branch>`. An `index.lock` git left is named in the reason; asha does not remove it |

To read a kept result before applying it, run `git fetch <path> <branch>` in the folder, then `git log -p HEAD..FETCH_HEAD`. A copy-out refused outright (`not accepted: copy-out refused: <reason>`) or a task that could not stop its processes keeps nothing, and your repository is as it was.

### Data folders: `--set-data-folder`, `--unset-data-folder` <span class="badge built">built</span> {#data-folders}

A team that reads a folder of the user's data — the model training team's job folder — says `"dataFolder": true` in its `team.json`, and its folder is granted on this machine by hand. Neither command starts a daemon; each reads the tree's definitions and writes `ASHA_HOME/folders.json` under its lock, mode `0600`.

- **`asha --set-data-folder team=<id> path=<path>`** stores the folder's real path under `folders.json`'s `dataFolders` and prints `data folder of team <id> set: <path>`, exit `0`. It runs no git command and leaves the coding folders (`recipes`, `teams`) as they were. It is refused, one `✗` line, exit `1`, for a team the tree does not define (naming the id), a team whose `team.json` does not say it (`✗ team <id> takes no data folder (its team.json does not say "dataFolder": true)`), and a path that is not there, is not a folder, is `/`, is or holds your home folder, is in or around `ASHA_HOME`, lies under `~/Library` or a credential folder, is reached through a symbolic link, or is, holds or lies inside any coding folder (each naming its rule; the overlap is checked again under the lock). A missing or second `team=` or `path=`, or another word, is the usage line, exit `2`.
- **`asha --unset-data-folder team=<id>`** removes that team's data folder alone: `data folder of team <id> removed`, exit `0`; one with none set is `✗ team <id> has no data folder set`, exit `1`.

**At launch** ([`--launch team=`](#launch)), before any model or container: a team that says `"dataFolder": true` with none set fails `✗ module_refused: team <id>: team <id> has no data folder: set one with asha --set-data-folder team=<id> path=<path>`; the folder's checks run again as at the set; `run/` is made in it for the daemon's own staging of public datasets; and one folder holds one run at a time — a second launch on it, of any team or channel, is refused naming the first, `the folder <path> is held by the launch team <id> on channel <channel>`, until the first's last member is gone. A run's stages go to the folder its launch holds: a `--set-data-folder` while it runs takes effect at the team's next launch. Nothing of the folder is mounted in any container: the team's own pack's jobs read it as the root `job`, read-only.

### Modules: `--install-module`, `--uninstall-module`, `--set-secret`, `--enable-module`, `--approve` <span class="badge built">built</span> {#modules}

*Built by `docs/plans/archive/extension-modules.md`, 2026-10-02* ([Modules](../architecture/modules.md); [`src/cli/modules.ts`](../../src/cli/modules.ts)).

- **`--install-module path=<dir> [archive=<file>] [--yes]`** installs a module from a directory — this repository's `modules/<id>` or a separate package, checked identically — refusing while a daemon of the home answers (`✗ a daemon is running for this home; stop it first: asha --stop`, exit 1) and otherwise holding `daemon.lock`. It downloads nothing — but for a team pack, below. It prints the summary (id, version, hosts with every wildcard, secrets, each tool with its classes, bound and description, its parameters' descriptions and each enum's values, the cost model and its approval) and asks `yes` at a terminal; off one only `--yes` proceeds. When the module's installed copy already holds the same files — any module but a team pack with a Python environment, whose images and venvs only this command builds — it asks nothing, copies and builds nothing, and says `✓ module <id> <version> is already installed`, exit `0`. A command plugin needs `archive=`, its release archive for the colima VM's architecture: without it the refusal names the URL to download and the sha256 the file must have; a path that does not exist, a link, a FIFO, a device, a socket, a directory, a file over 1 GiB or one whose sha256 differs is refused, naming the path. A refusal shows what the module holds with its invisible and control characters as `\u` escapes, as the summary does. Only a licence on the allowlist is installed (`MIT`, `ISC`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`); for a command plugin only the program's own licence is checked. **A team pack** (`kind: "TeamPack"`; [team packs](../architecture/modules.md#packs)), such as `./asha --install-module path=modules/image_generation --yes`, is a whole team: its summary adds the members and their models, its catalogue entries with their licences, each Python environment and each command; `archive=` is refused. Once confirmed it builds each environment — a `container` one's image, downloading its wheels by hash and building it only when colima does not hold its tag already, a `host` one's venv, which pip fills from PyPI by hash — and, for a `host` one, downloads and verifies its models from huggingface.co and signs its App Sandbox bundle; with `--verbose`, each step prints `› python <env>: …`.
- **`--uninstall-module id=<id> [--yes]`** removes the module and its secrets, under the same rules. A module whose `module.json` is missing or is not a manifest this asha accepts — one an upgrade's stricter checks refuse, which stops the daemon's start as well — is removed all the same: its id and the reason, escaped, are printed in place of the summary before it asks (*since 2026-10-23, the cleanup review's R2-DESIGN-025: the command failed on that manifest and removed nothing*).
- **`--set-secret module=<id> name=<NAME>`** stores one of the module's declared secrets, read from standard input only (`pbpaste | asha --set-secret module=tavily name=TAVILY_API_KEY`): an argument is a usage error, and it refuses at a terminal, where the value would show as typed. It writes the store itself, never through the daemon, and prints only the name and the length. A second writer meanwhile is refused naming the holder's pid; run it again. The value is one line: standard input holding a later line with anything in it is refused, nothing stored (`✗ standard input held more than one line, and a secret is one line: nothing was stored`, exit 1), since a module's output is redacted line by line; blank lines after it are ignored (*since 2026-10-23, the cleanup review's R2-DESIGN-026: the first line was stored and the rest dropped without a word*). An argument other than `module=` and `name=` is a usage error naming it by its position alone, never its text, which may be the secret pasted there (*since 2026-10-23, R2-SECURITY-008: it was printed back*).
- **`--enable-module id=<id> conversation=<usd> day=<usd> month=<usd>`** turns on a metered module with all three caps, each at most its manifest's approved cap and at most 9007199.25474099 USD, the most the meter holds ([the meter](../architecture/modules.md#cost)): through the daemon when one answers (its `409` reasons `not_installed`, `not_metered` and `over_cap` printed, exit 1), else under `daemon.lock`, writing `metering.json` itself.
- **`--approve id=<id> [--yes]`** shows a call an agent asked to make and approves it ([approvals](../architecture/modules.md#approvals)). It prints the request on stderr — agent, channel, conversation, `<module>/<tool>`, the arguments and the sha256 it computes from what it printed, every invisible or direction-changing character as a `\u` escape (`\u202e`; above U+FFFF `\u{e0041}`) and an accented letter as itself — then asks `Approve this call? Type yes to approve: ` at a terminal and approves only on the exact answer `yes`; off a terminal only `--yes` approves. asha then makes the call, and `--approve` prints `✓ approval <id>: asha made the call <module>/<tool>: ok` and the result's JSON, then the agent's reply, exit 0; or `✗ approval <id>: asha's call <module>/<tool> failed: <reason>`, or for a command that exited non-zero `✗ approval <id>: asha's call <module>/<tool> ran and exited <n>` and its result, exit 1.

| `--approve` refuses with | When | Exit |
|---|---|---|
| `✗ approval <id>: unknown`, `expired`, `agent_gone` | no such request; past its 10 minutes; its agent has left | `1` |
| `✗ approval <id>: the request's sha256 does not match what was shown` | the daemon's sha256 differs from the one computed from the printed fields; nothing sent | `1` |
| `✗ approval <id>: not approved` (`: not at a terminal, and --yes was not given`) | any answer but `yes`; the request stays pending | `1` |
| `✗ approval <id>: mismatch` | the daemon's check of the sha256 sent | `1` |
| `✗ approval <id>: the daemon is stopping` | 503 | `1` |
| `✗ unknown_handle: <agent> could not be given the result of approval <id> (it has left); the call's outcome: …` | the agent left while the call ran: the call was made, the result reached no agent | `1` |
| `✗ pending_full: <agent> could not be given the result of approval <id> (<the refusal's detail>); the call's outcome: …` | a persisted agent holds 32 unsaved deliveries or 4 MiB of them: the call was made, the result reached no agent (logged `module.approval_undelivered`); the detail is the message refusal's — the record's size and bound, and why it is full ([saved state](#state)) | `1` |
| `✗ approval <id>: the request's arguments are not RFC 8785 JSON` | the arguments the daemon sent are not their own canonical string (a duplicate key, a space); nothing sent | `1` |
| `✗ approval <id>: no outcome within <n> ms; the call may still complete: see the audit` | no outcome within the tool's `timeoutMs` + 10,000 ms (heartbeats do not count) | `1` |

### `--accept-all-licenses` by itself <span class="badge built">built</span> {#accept-all-licenses}

`asha --accept-all-licenses`, with nothing else on the line (`--verbose` aside, before or after), agrees to every model licence and pack notice this home has not agreed to, **launching nothing and starting no daemon** (the owner's report of 2026-12-19: the flag the usage names answered with the usage when it stood alone; policy R282, a state the website's Chat can be refused in names its own fix). It exists so the one command that fixes a refused launch, the website's Chat above all, is a command and not a launch.

- **What it agrees to.** In a home that has never agreed, every known item (the lists a first launch is asked, `docs/plans/archive/licence-agreement.md` R2): the models of the tree's `catalogue/`, of every pack under `modules/` **and of every pack installed in the home** (`ASHA_HOME/modules/`, read as the daemon's start reads it: an installed copy shadows the tree's pack of the same id, so its notice and catalogue are the ones agreed), each under its licence, and every pack's notice with the thumbnail container's. In a home that has agreed, each known item it has not — one added, or whose licence file or revision changed, since. An entry of the catalogue that does not load is no item.
- **How it is recorded.** Exactly as a launch's yes is: one entry appended to `ASHA_HOME/licence-agreement.json` (`0600`) through the same writer — `agreedAt`, `how: "flag"`, the harness version and the lists — every earlier entry kept byte for byte. It runs the daemon's own check over that file in the CLI's process, as `--cloud artifacts on` does, so a daemon already running reads the yes at its next launch. **The write is under a lock the daemon's route takes too** (`LicenceAgreements.agree`, `ASHA_HOME/licence-agreement.json.lock`, a pid lock waited for up to 10 s): the read, the check and the replacing rename of one yes are one process's alone, so a yes from a running daemon and this command's are one after the other and neither entry is lost; a command that finds the lists changed by the other's yes looks again (up to 3 times) and says `nothing to agree to` if that yes covered them. A lock held by a live process for the whole wait is `✗ …licence-agreement.json.lock is held by live process <pid>, which is writing the licence agreement; waited <ms> ms for it: nothing was written, run it again`, exit `1`; one left by a process that died is cleared.
- **What it prints.** On stdout, `✓ agreed (--accept-all-licenses) to these model licences and pack notices:` and each licence with its models and sources, then each pack's notice in full, then `Saved in <file>, as a launch's yes is.` and the closing sentence every agreement ends with. With nothing outstanding: `✓ nothing to agree to: every model licence and pack notice this home knows is already agreed (<file>).`, exit `0`, nothing written.
- **Refusals.** A `licence-agreement.json` that does not parse, or lists that changed between the reading and the saving: a `✗` line on stderr, exit `1`, the file left as it was (an invalid file is never taken for a yes; remove it, and the next launch asks again).
- **Not a team's subset.** It agrees to what is outstanding in the home, not to one team's: a team's launch uses the rung its model ladder takes at the launch, which only the launch knows, and a launch of any team or application, including one from a pack installed in the home, is asked no more than this agrees to.

### `--stop` <span class="badge built">built</span> {#stop}

`stop` sends SIGTERM (no build warning: stopping is its fix) and polls every 200 ms. The daemon marks `daemon.json` `stopping: true` and answers 503 (`reason: 'stopping'`) to control requests, stops its agents — each finishing the work it has started, up to 2,225 s ([stopping](../architecture/channel.md#stop)) — then closes its listener, stops the model servers, releases its lock, and removes `daemon.json` (`stopDaemon` in [src/daemon/compose.ts](../../src/daemon/compose.ts); [a stopping daemon](../architecture/index.md#stopping)). A daemon already stopping is sent no signal: `stop` waits for its pid the same way (debt-paydown R16).

| Outcome | Output | Exit |
|---|---|---|
| Stopped | `stopped (pid <pid>)` | `0` |
| Nothing to stop | `not running` | `0` |
| Still alive after 2,250 s | `✗ daemon pid <pid> is still running 2250000 ms after SIGTERM` | `1` |
| Already stopping, still alive after 2,250 s | `✗ daemon pid <pid> is still running 2250000 ms after this --stop began waiting for its stop` | `1` |

#### One channel: `--stop channel=<channel>` {#stop-channel}

`--stop channel=<channel>` stops that channel's agents and leaves the daemon running: it sends `POST /v1/channel/stop` ([APIs](../architecture/index.md#apis)), and the daemon stops each agent on the channel as its own stop does ([one channel's stop](../architecture/channel.md#channel-stop)), removes the channel's file space, then stops each model server no agent still needs ([Models](../architecture/models.md#serving)). It never starts a daemon. With `--verbose` it first prints `› stopping <handle>, … on channel <channel>` on stderr (`ChannelStopPrinter` in [`src/shared/lines.ts`](../../src/shared/lines.ts); the portal's [Stop demo](../portal/index.md#demo-stop) prints the same lines).

| Outcome | Output | Exit |
|---|---|---|
| Stopped | `stopped <handle>` per agent, then `stopped the model server for <model>` per server stopped | `0` |
| Nothing on the channel: no agent, no launch in progress, no team's persistence | `✗ no agent is on channel "<channel>"` | `1` |
| No daemon running | `✗ no daemon is running` | `1` |
| The stop failed | the agents it stopped, then `✗ <detail>` (`✗ the stop of channel p05-1 failed: worker-a-1 still running after the stop`) | `1` |
| The daemon closed the stream first, or cut it (a defect in the daemon, logged `http.handler_failed`) | `✗ the daemon closed the stop of channel <channel> before it was done`, and for a cut its cause: `(other side closed)` | `1` |
| A malformed argument (`channel=`, `name=x`, a bad name) | `--stop takes nothing, or channel=<name> (…)`, then the usage | `2` |

### `--list-state` and `--reset-state` <span class="badge built">built</span> {#state}

What persisted agents and teams have saved (`docs/plans/archive/agent-persistence.md` R5, R16; [where things live](../architecture/index.md#state)). Both go through the daemon when one answers (`GET /v1/state`, `POST /v1/state/reset`, with the control credential); with none, they read and change the files themselves, holding `daemon.lock` for the command so no daemon starts meanwhile — except an erase, which needs a daemon and starts one ([`src/cli/state.ts`](../../src/cli/state.ts)).

```
./asha --list-state
./asha --reset-state all | channel=<channel> [name=<name> [team=<team>]] [--yes]
./asha --reset-state notes=<team> [--yes]
./asha --reset-state channel=<channel> [name=<name> [team=<team>]] user=<id> [--yes]
./asha --notes team=<team> [kind=<kind>] [channel=<channel> user=<id>]
```

**Team notes** (`docs/plans/archive/team-notes.md` R15–R17; [team notes](../architecture/memory.md#team-notes)) are saved state too. `--list-state` lists each file as `team <team>/server notes …` or `team <team>/user/<channel>/<key> notes …`, never `full`. `--reset-state all` removes every team's notes, `channel=<c>` (no `name=`) that channel's users' notes in every team, and `notes=<team>` — alone, listed and confirmed as `all` is — every note of one team, each printed `removed team <identity> notes (<n> bytes)`; `name=` removes none. An erase of `user=<u>` without `name=` also removes that user's notes file of the channel in every team, `erased user <u> from team <team> notes (<n> notes, <b> bytes)`, and a user with notes but no memory is erased, not refused. A reset or erase that would remove a team's notes is refused while a member of that team runs or its launch is in progress: `✗ team <team> is online on channel <c>; stop it first (asha --stop)`.

**`--notes`** prints a team's notes through `GET /v1/notes`, or with no daemon from the files under `daemon.lock`: one line a note, `<at> server <kind> <key> <author> <text as JSON> [<evidence>]` or `<at> user <channel>/<user> <kind> <key> <author> <text as JSON> [<evidence>]`, newest first, then `total <n> notes, <b> bytes`; `no notes for team <team>` when there are none; exit 0. `channel=` and `user=` go together. Each argument is checked before any path is formed, exit 2 naming it (`✗ team: "../x" is not a team's id`); any other command line is `✗ --notes takes team=<team> [kind=<kind>] [channel=<channel> user=<id>]`, exit 2.

**`--list-state`** prints one line per saved asset, `<agent|channel> <identity> <memory|workspace|board|files|transcript|uploads> <bytes> <savedAt>` (a channel's `files` counting its file table's bytes too; its `transcript` the bytes of its [transcript](#transcript) files and the newest one's time), with ` full` when a bound was reached and ` tainted` when a channel was saved while an agent that keeps memory was online on it; then `agent <identity> pending <bytes> <savedAt>` for each agent with unsaved messages (the oldest one's time); then `total <bytes> in <n> assets`. An identity whose pointer or record does not read, or a stray file where the store keeps only directories, is listed as asset `unreadable` with the bytes under it and `savedAt` `unknown` — the daemon refuses to start over it (`StateStoreCorrupt`, naming the path), and `--reset-state` of the selector that covers it removes it whole (`removed … unreadable (<n> bytes)`). Nothing saved: `nothing saved`. An identity is `<channel>/<team or ->/<name>`. Exit `0`.

**`--reset-state`** removes exactly what it names — one agent (`channel= name=`, with `team=` for a team member), a channel's agents, its board, its files, its transcript and a team's [resume record](../architecture/channel.md#resume) (`channel=`; for files saved [in increments](../architecture/channel.md#files-increments) the bytes it reports are the index's and every kept generation's copies, as `--list-state` lists them), or everything (`all`, every transcript included) — printing `removed <agent|channel> <identity> <asset> (<bytes> bytes)` for each, an agent's `pending` record among them; exit `0`. With a channel, or `all`, go the files people sent it that wait for a message or go with the next (`ASHA_HOME/uploads`; the asset `uploads`, listed a line a channel), though nothing else is saved there. A channel's reset, or `all`, first removes its [jobs](#jobs) — each one's folder, record folder and log — one `removed channel <channel>/<id> job (<bytes> bytes)` line each, and is refused `online`, naming the job, while one is `starting` or `running` or its file is served. For `all` and `channel=` it first prints the matching `--list-state` lines and total, then on a terminal asks you to type `reset`, and off one needs `--yes`; anything else is `✗ reset cancelled`, exit `1`. An identity that is online (or being erased) is refused and nothing is removed: `✗ <identity> is online; stop it first (asha --stop)`, exit `1`. A channel is online while an agent is on it or a launch onto it is in progress, while a team's persistence is published there — its members may all have exited; `--stop channel=<channel>` finalises it — and while a reset of it runs. While a reset runs, a launch of an agent identity it removes is refused `identity_in_use`, and a team launched onto a channel it removes waits for it to end (`team.waiting`, `behind` `--reset-state`), then finds nothing saved (the cleanup review's R1-DESIGN-002). A selector matching nothing: `✗ nothing saved matches <selector>`, exit `1`. A malformed one (a bad name, `team=` without `name=`, `all` with anything): `✗ …`, exit `2`, before any path is formed. A channel's reset, and `all`, also remove that channel's (every channel's) jobs — each job's record, folders, sealed output and log — a line `removed channel <channel>/<job id> job (<bytes> bytes)` each, even when nothing else was saved; while one of them is `starting` or `running` the reset is refused, naming the job, and removes nothing (resource-scheduler R30).

**`--reset-state … user=<id>`** erases one user's saved memory from the agents named ([persisted memory](../architecture/memory.md#persisted)), and, from an agent whose image declares `"eraseUser": true` and keeps no memory, that user's files in its saved `/workspace` ([erasing one user](../architecture/memory.md#persisted)); any other agent's `/workspace` (a memory agent's too), the board, the channel's files (`/channel`, the files that user attached included) and a persisted channel's file table are shared by every user and kept. It also removes every line of the channel's [transcript](#transcript) whose user is `<id>` — whatever agent `name=` names — and the files that user sent the channel that the server still keeps (`erased user <id> from channel <channel> uploads (<n> files, <n> bytes)`), printing `erased user <id> from channel <channel> transcript (<n> lines, <n> bytes)`; a channel with a transcript and no saved memory is not `nothing saved`. It prints, per agent, `erased user <id> from agent <identity> memory (<n> files, <n> bytes)` or `no memory of user <id> in agent <identity>` — `workspace` in place of `memory` for an agent whose workspace was erased — `erased user <id> from agent <identity> pending (<n> messages)` when it also removed that user's unsaved messages, `kept <kind> <identity> <asset>: shared by every user of the channel, not erased`, and `✗ could not erase user <id> from agent <identity>: <reason>` for one that failed — with the `pending` line when that user's unsaved messages were removed before the failure — going on to the next; exit `0` when every agent was erased or held nothing of the user, else `1`. The reasons: `erase_unsupported`, `exit_nonzero`, `timeout` (60 s), `bad_output`, `save_failed`, `erase_not_subset` — each leaves that agent's saved state as it was. An image that erases a person is trusted to know which of its workspace's files are theirs (`docs/plans/chat.md` R201): the daemon checks only that the erase added nothing and changed nothing it kept, by bytes and by mode, and answers `erase_not_subset` otherwise; a workspace's failure is logged with no file name (a person's file is named by a hash of the user), and an image whose definition is missing or cannot be read is answered `erase_unsupported` for that workspace alone, the other agents going on. `channel=` without `name=` confirms as a reset does, listing the saved memory, transcript, uploads and notes it names, and each saved workspace the erase reaches (the daemon's listing marks it `erasable`), so the listing names every saved asset the erase would reach, Chat's per-person workspace among them, and `✗ nothing saved matches …` is said only when nothing does (R197); a selector whose only matches are kept workspaces prints their `kept` lines and exits `0`. An erase never takes your login name: `user=` is required, and `all … user=` is refused, exit `2`. The answer is a stream with heartbeats, so a long erase is not cut by the 60 s silence bound.

> [!WARNING] What saved state costs, and what a reset does not reach
> - **Anyone who can run `asha` can read, reset or erase any user's saved state by naming them:** saved memory, `/workspace` and a persisted board are served to whoever claims the user name or uses the channel (D2).
> - **A full `/memory`** (64 MiB, 4,096 files or 8,192 entries for the whole agent) stops being saved for every user of that agent, each later checkpoint failing `over_bound` (`state.save_failed` in the log each time; the `⚠ … not being saved` line once per agent per daemon run), until a reset or an erase makes room.
> - **A full record of unsaved messages** follows: a failed checkpoint keeps every message the agent was sent since its last saved one (at most 32, or 4 MiB), so an agent whose checkpoints keep failing refuses messages once that record is full, `✗ pending_full: agent <identity>'s record of unsaved deliveries is full: it holds <n> entries and <b> bytes, …; its checkpoints have failed since <time>, so they clear none of its entries; to clear it: asha --stop channel=<channel>, then asha --reset-state channel=<channel> name=<name>[ team=<team>]`, and the channel shows the `⚠ … record of unsaved deliveries is full …` line once. That reset removes the agent's memory and `/workspace` with the record: nothing it was sent is dropped without it (the owner's answer to `persisted-pending-over-bound`, 2026-10-23). A full record whose checkpoints are not failing says so instead (`its checkpoints are not failing, so its entries leave as it acknowledges their deliveries and their conversations finish`), and clears as the agent works.
> - **Backups** (Time Machine) made before a reset or erase still hold what it removed; so does the info-level `channel.user_online` log line.
> - **An erase removes one user's own memory, not what others' memories say about them:** another user's saved memory that mentions them is kept (agent-persistence R16). *Corrected 2026-09-29 by the completion review: this limit was missing.*

### `--transcript` <span class="badge built">built</span> {#transcript}

A channel's transcript, turn by turn: what each message said in full, what each model call was asked and answered — its thinking, its text, its tool calls with their arguments — and what each module call was given and returned (`docs/plans/archive/inspectable-logs.md` R7). It reads the files under `logs/transcripts/<channel>/` alone, so it works with no daemon and starts none; their format, retention, caps and redaction: [Transcripts](../architecture/transcripts.md).

```
./asha --transcript channel=<channel> [conversation=<id>] [since=<YYYY-MM-DD>]
```

`conversation=` keeps one conversation's lines (joins and leaves have none, so are left out); `since=` starts at that UTC day's file. Each entry (a text's later lines indented two spaces):

```
<ts> <conversation> <from> → <to or everyone> <kind>[ <role> <call>]: <text>
  attached <name> <path>
  returned <name> (<size> bytes)
<ts> <conversation> model <handle> <recipe> <model> <prompt>+<completion> tokens <finish reason or failure>
  thinking: …
  text: …
  tool <name> <arguments JSON>   (a failure's: <streamed arguments, raw>)
  detail: …
<ts> <conversation> module <handle> <module>/<tool> <outcome> <ms> ms
  arguments: <JSON>
  result: <JSON>   (or detail: … for a failure)
<ts> - <agent> joined
<ts> - <agent> left: <detail>
```

A presence status has `-` for its conversation; a count the stream did not reach is `?`; an answered call with no finish reason ends `-`. A failed call's tool lines are the tool calls streamed before it ended, their arguments as raw text, perhaps cut short: the clue to a `truncated` call. System prompts (an exchange names each by its sha256) and ended conversations are in the files but not printed; `jq` reads them. On a terminal, control characters are replaced, as in every message the CLI prints. Exit `0`; `✗ no transcript of channel <c> in <dir>` or `✗ no transcript lines of channel <c> …`, exit `1`; a line that does not parse (a crash can leave one half written), or parses to no JSON object, is skipped with `⚠ <file>:<line>: not a transcript line, skipped` and every other line still printed — the newest file's last line, which the daemon may be writing, with `⚠ <file>: its last line is still being written`; a malformed argument, `✗ …` and the usage, exit `2`.

### `--portal` <span class="badge built">built</span> {#portal}

```
./asha --portal [user=<id>]
```

Opens the [portal](../portal/index.md), asha's web page, in your default browser. It finds or starts the daemon as a message does and takes your user ID from `user=` or, without it, from your login name, as a message does (its `›` line when converted, its `✗` line and exit `1` when it cannot be one). It writes `ASHA_HOME/portal.html` (`0600`, renamed into place, replacing an earlier one), whose only content sends the browser to `http://127.0.0.1:<port>/#c=<credential>&u=<user ID>` — the fragment is read by the page and never sent in a request — and runs `open` on it (found by `PATH`), bounded by 10 s.

| Outcome | Output | Exit |
|---|---|---|
| Opened | `portal: http://127.0.0.1:<port>/` on stdout | `0` |
| `open` could not start, exited non-zero, or ran 10 s (killed) | `✗ could not open a browser (<reason>); open <ASHA_HOME>/portal.html in one` | `1` |
| Any argument but `user=` | `--portal takes only user=<id>` and the usage | `2` |
| `user=` naming no valid user ID | `✗ <why>`, as `--reset-state` says it (e.g. `✗ a user ID is 1 to 32 characters: …`); nothing written or opened | `2` |

The credential is in no output, no process's arguments and no log record. asha never removes `portal.html`; it holds a credential that dies at the daemon's next start.

### `--app` <span class="badge built">built</span> {#app}

```
./asha --app <application> [user=<id>]
```

Opens an [application](../architecture/modules-app-image-generation.md) — `image-generation` and `chat`, among the applications the daemon serves — in your default browser, as [`--portal`](#portal) opens the portal (`docs/plans/archive/applications.md` R57). It finds or starts the daemon, reads the applications the daemon serves from `GET /v1/apps` (bounded by 60 s, as a workflow's listing is), and asks `POST /v1/apps/open`, with the daemon's key, for a **one-time opening code** (good for 60 s, once; `docs/plans/chat.md` R3, bounded as the listing is). It then writes the same `ASHA_HOME/portal.html` (`0600`), sending the browser to `http://127.0.0.1:<port>/apps/<application>/#o=<code>`, and runs `open` on it, bounded by 10 s. **The page never holds the daemon's key**: it trades the code, once, for an application key of its own, good for that application and that user for 12 hours (the page's side: [the portal](../portal/index.md#open); the routes: [the APIs](../architecture/index.md#apis)). The code is in no output, no process's arguments and no log record; the daemon's key is in none of them either, and not in the file. An application whose files changed or whose team is not installed still opens: its page says which. The portal's [Applications view](../portal/index.md#applications) opens an application the same way, in a tab of its own, but lists one that is not ready with its reason and does not open it.

Who you are in the application: for an application **without** an API, `user=<id>` or, without it, your login name, as `--portal` takes it (a name that cannot be a user ID is refused, exit `1`), and the code is made for that user. The login name's default is settled only once the application is known to take a user, so an unusable login name is refused for an application without an API alone. An application **with** an API (`api` in its manifest; `GET /v1/apps` lists it) always uses this Mac's account, the user the daemon derives from the login name: asha sends none, announces no default and settles none, and `user=` for it is refused before anything is asked to open; when the login name converts to no user ID the daemon refuses the opening (400), its line naming the login name and offering no `user=` (which would be refused). A message to the application's channel as another user (`channel=app-<slug> user=bob`) is refused with the daemon's reason in the line (`HTTP 403: … an application with an API always uses this Mac's account`).

| Outcome | Output | Exit |
|---|---|---|
| Opened | `app: http://127.0.0.1:<port>/apps/<application>/` on stdout | `0` |
| A name the daemon does not serve | `✗ no application named <name>: the daemon serves <names, or none>`; nothing written or opened | `1` |
| The daemon refuses the opening code | `✗ the daemon refused the application opening: HTTP <status>: <body>`; nothing written or opened | `1` |
| The daemon's answer holds no code, or none in 60 s | `✗ the daemon did not answer an opening code for <name>` or `✗ the application opening: no answer in <ms> ms`; nothing written or opened | `1` |
| `open` could not start, exited non-zero, or ran 10 s (killed) | `✗ could not open a browser (<reason>); open <ASHA_HOME>/portal.html in one` | `1` |
| No name, a name not of `^[a-z][a-z0-9-]{0,27}$`, or any argument but `user=` after it | `--app takes an application's name (…), then only user=<id>` and the usage | `2` |
| `user=` naming no valid user ID | `✗ <why>`, as `--portal` says it | `2` |
| `user=` for an application with an API | `✗ <title> always uses this Mac's account; leave out user=`; nothing written or opened | `2` |

### `--server` <span class="badge built">built</span> {#server}

`server` runs the daemon in the foreground, as the background start does. `startDaemon` takes `daemon.lock`, listens on `127.0.0.1` (OS-picked port), writes `daemon.json` (`{pid, port, credential}`, mode `0600`, [below](#daemon)), and on SIGINT, SIGTERM or SIGHUP (a closed terminal) shuts down as [`--stop`](#stop) describes, exit `0`. Once `daemon.json` is written the start also ensures the repository's own modules are installed — every TeamPack and ToolModule under `modules/` of the checkout the daemon runs from, installed or reinstalled as the auto-start's ensure does (`module.install_progress` in the log), never delaying the start: a first install builds images and venvs while the daemon serves, and a launch of a team whose pack it is installing waits for it. An ensure that fails is logged `daemon.module_ensure_failed` and the daemon serves on; its launches are then refused `module_refused`, naming the install command, as before. Every signal goes to the daemon's one stop trigger, which the portal's `POST /v1/stop` calls too: the first request starts the stop, logged `daemon.stop_requested` with its `source` (`signal` and the signal, `portal`, or the daemon's own [lifetime](../architecture/index.md#lifetime): `parent_exited` and the `pid` — never idleness, since 2026-12-05); a later one (a second Ctrl-C, a shutdown during `asha --stop`, a signal after the portal's stop) is logged with `ignored: true` and changes nothing ([`src/cli/signals.ts`](../../src/cli/signals.ts), `RunningDaemon` in [compose.ts](../../src/daemon/compose.ts)). `--server` exits `0` once the stop is done, whoever began it. Run by you, it stays until you stop it; a daemon a command started for you leaves after 30 idle minutes (`ASHA_IDLE_EXIT_MS`, [below](#env)). *(Changed 2026-10-02 by `docs/plans/archive/portal.md` R14: the records were `daemon.signal`.)*

Banner: `asha <version> serving on 127.0.0.1:<port> (pid <pid>); home <home>`. Log records go to `logs/daemon.jsonl` and stderr (`JsonLinesLogger` in [src/daemon/log.ts](../../src/daemon/log.ts)). Failures: `jq -c 'select(.level=="error")' ~/.simplyautonomous/harness/logs/daemon.jsonl`.

A live lock holder makes `acquirePidLock` throw `LockHeld`, uncaught, so Node exits `1`; a dead holder's lock is retaken.

TODO: no captured run of --server, or of a second --server refused by the lock, yet

### Cloud Connect: `--login`, `--logout`, `--cloud` <span class="badge progress">in progress</span> {#cloud}

*Built by `docs/plans/archive/cloud-connect-binding.md`, 2026-11-26* ([`src/cli/login.ts`](../../src/cli/login.ts), [`src/daemon/cloud/`](../../src/daemon/cloud/index.ts)). Optional: a server nobody binds makes no request to the SimplyAutonomous.AI cloud at all, and everything else on this page works the same bound or not.

- **`--login [no-browser] [agree[=<user name>]] [user=<id>] [cloud=<address>]`** binds this server to a SimplyAutonomous.AI account by the device flow. It makes a new Ed25519 key, names the server after the computer — each character outside letters, digits, space, `.`, `_` and `-` made a hyphen, cut to 40 characters — and prints `This server is named <name>, after this computer; you can rename it on the website.` Then, on every login and before the cloud is asked for a code, the hardware notice (the plan host-facts R7, number 1, since 2026-12-03): `While this server is bound, it tells your SimplyAutonomous.AI account what machine it is:` / `its model, chip, CPU and GPU core counts, total memory, disk size and macOS version. The` / `account keeps them on this server's record until you unbind it (asha --logout). Its serial` / `number, hardware UUID, user names and network addresses are never sent.` Since 2026-12-19 `asha --cloud hardware off` stops it and `asha --cloud hardware on` turns it on again after the same notice and an agreement (the owner's `hardware-sharing-off-switch`, which replaced the answer of 2026-12-03 that only `asha --logout` ends it; [`--cloud hardware`](#cloud)). Right after it, the applications' line (`docs/plans/archive/applications.md` R64, since 2026-12-03): `Applications you open in the website may start their own teams on this server; `asha --cloud apps off` stops that.`, and the binding it makes starts with that switch on ([`--cloud apps`](#cloud)). Then `To bind this server, open <address> and enter the code <code>`: on a Mac outside an SSH session it opens that page in the browser (`It is open in your browser.`); with `no-browser`, in an SSH session (`SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY` set) or off a Mac, it prints a QR code of the address instead. It polls the cloud at the interval the cloud gives, held to 5–60 s and only ever lengthened by a `slow_down`, until the code is confirmed on the website and the binding approved from the email, then prints `Bound to <user>.` and exits `0`; past the code's `expiresIn` and its approval's four 10-minute windows it says the code expired. The verification address is opened or printed only when it is at the cloud's own site (`test.simplyautonomous.ai` for `api-beta`, `simplyautonomous.ai` for `api`), and every string from the cloud is printed with its control characters as visible escapes. The cloud is `https://api.simplyautonomous.ai` unless `cloud=` names another; only `https` is accepted (`✗ cloud=: "<address>" is not https: the cloud is reached over HTTPS only`, exit `2`) — `http://127.0.0.1` only inside the test suite, behind a switch no word or variable sets. **Run it as the user the daemon runs as:** the binding is a file under that user's `ASHA_HOME`, so a daemon started by launchd or any other way for that user checks in as bound with nobody signed in. A daemon already running checks in from its next start. Where the cloud's answer offers Cloud Connect 2's live sessions (`relay: true`), it prints, before the code, the six telemetry lines of text 5 (since 2026-12-21, the owner's answer (a) to D-0008: `This server measures its load every 15 seconds while it runs and keeps the last 15 minutes in memory only.` … `Turn it off at any time on this machine:  asha --cloud telemetry off`; they name CPU use and GPU use, say the page sees the minutes the server holds, and say that while memory is low the owner alone also sees the short names of the programs using the most memory) and, once bound, asks `Bound to <user>. If this is your own account, press Enter to let its browser see this server's load; Ctrl-C leaves it off.`: Enter stores telemetry on, Ctrl-C or the input's end keeps the binding with it off, and it says `Telemetry is on|off for this server.` Off a terminal it asks nothing and stores telemetry on only with the word `agree`, or with `agree=<user name>` naming the account bound (another name leaves it off). Where the answer does not offer it, nothing of telemetry is printed and it is stored off. Binding is the opt-in for the doorbell: live is on for a new binding. Every bind writes `cloud/host-facts.json` (`0600`) with the host id, `notice` (the hardware notice's number, 1: only a binding that holds it sends the machine's description in its check-ins, so a server bound before 2026-12-03 sends none until its owner agrees to the notice, at the question `--login` asks it once or with `asha --cloud hardware on`; `null` once the owner said no or ran `asha --cloud hardware off`, and the stored `usageText` is kept by both) and `usageText`: the agreement text's number (5 since 2026-12-21; a stored 3 or 4 still counts for what it allowed, and a stored 6 reads at text 5's scope before a later release stores 6, FM-E06-S01-T07) when it stored telemetry on, else `null`; on a binding with no channels stored, the live sample adds the server's core count, CPU share and GPU use only while it holds the current number, so `asha --cloud telemetry on` alone does not add them, and `asha --logout` removes the file. Where channels are stored, the channels agreement decides instead: agreeing to the present text (5, or the earlier text 3 or 4 that a stored 3 or 4 keeps) at `--login` or `--cloud channels watch|on` adds them (with telemetry on), and `--cloud channels off` stops them. Where the answer offers Cloud Connect 3's channels too (`relay: true` and `channels: true`), it prints instead of the telemetry lines, after `bind/start` and before the code, the agreement (`Binding this server to your SimplyAutonomous.AI account lets that account's signed-in browser` … `Press Enter to agree and bind, or Ctrl-C to stop.`): what the browser may read, see and write — its `see` row names, beside the load, the names of installed applications and the progress of their jobs since text 2 (the owner, 2026-12-02), and CPU use and GPU use since text 3 (the same day, the plan host-facts R10; a channels agreement for text 1 or 2 reads as none and is asked again), and since text 4 (the owner, 2026-12-16, `chat-api-legal-sentences`) a `use` row for the applications that have an API of their own, which the people the server is shared with may use as well, a sentence that an application's team may send what is typed to outside services set up on this server, from this server and at the account's own cost, `asha --cloud channels watch` read only for the website's applications as well, and `asha --cloud apps off` among the commands that turn it down; since text 5 (the owner, 2026-12-20, D-0004, FM-E02-S01-T02) its `see` row says the server measures its load every 15 seconds while it runs, keeps the last 15 minutes in memory only, and sends the browser the minutes it holds while the page is open, and that while memory is low the owner alone also sees the short names of the programs using the most memory, never their arguments, files or paths; a stored text 3 or 4 stays good and is not asked again, keeps its own limits and does not allow the held minutes or the program names, and since asha 0.2.16 a stored 5 reads as covering texts 3 and 4 (a login stores 5 from asha 0.2.17, `asha --cloud status` names it `text 5` without calling it older; a stored 6 reads at text 5's scope before a later release stores 6, and a 7 or more is refused as an unknown text is, FM-E06-S01-T07) — and the user its messages are posted as — `user=<id>`, or the login name converted as for a message, refused in the same words, and also when it has the form of another account's id (`c` and 31 hexadecimal characters), before anything is bound. **On a server already bound** it asks and sends nothing and changes nothing: it says `✓ already bound to <user>. To bind another account: asha --logout, then asha --login.` and exits `0` (R54 as the owner amended it on 2026-12-01); where `host-facts.json` holds no record for this binding (a server bound before the hardware notice existed, never asked) it first, at a terminal, prints the hardware notice and asks once `Turn on hardware details for this server? [Y/n]`: an empty line, `y` or `yes` stores the notice and says when the next check-in is due, any other line stores `notice: null` (so a later login does not ask again and lists hardware as off), and Ctrl-C or the input's end stores nothing; without a terminal it asks nothing, stores nothing and says `Hardware is off for this server: it has not been agreed to. To turn it on: asha --cloud hardware on`; a stored record, on or off, is honoured silently, and the binding, its host id and every other switch are untouched. Then, where the governing text is a stored 3 or 4 and telemetry is on, at a terminal, it asks once per binding (the owner's answer (a) to D-0008, 2026-12-20: "Login asks once and never repeats after an answer"; a login on a server already at text 5 asks nothing, and neither does one off a terminal) `Your approval is for text <3 or 4>. Show text 5 now? [Y/n]`: an empty line, `y` or `yes` goes on as `asha --cloud telemetry on` does for such a server (text 5 shown, Enter to agree), Ctrl-C ends the login (exit `130`), and any other line renews nothing and the login ends as before. Any line is an answer: it is recorded as `offered` in `host-facts.json` (`"offered": 5`, the text the offer was for, kept by every later write of that file and removed with it at `asha --logout`, so a new binding is asked once), and no later login asks, a no included; Ctrl-C and the input's end are not answers and record nothing, so the offer stays. `asha --cloud telemetry on` still renews after a no. Then, where any of live, telemetry, channels, file storage, apps or hardware is off, it adds `Off for this server: <names>. To turn them all on: asha --cloud all on` (`docs/plans/archive/cloud-connect-all.md` R10). At a terminal it waits for Enter, unless `agree` or `agree=<user name>` is given, and Ctrl-C or the input's end stops with nothing bound; off a terminal it goes on only with `agree` or `agree=<user name>`, and without either exits `2` with the code never shown, saying on stderr `Nothing is bound: the text above cannot be agreed to without a terminal. To agree, bind and turn on all Cloud Connect features: asha --login agree=<user name>, naming your account.` (cloud-connect-all R9, since 2026-12-05). Once bound, at a terminal, with either word or neither, it asks `Bound to <user>. If this is your own account: turn on all Cloud Connect features? [Y/n]` (cloud-connect-all R6 to R8; the owner, 2026-12-05: "it should prompt them to turn on all cloud connect features and the default should be yes"): an empty line, `y` or `yes` stores the channels `on`, telemetry on, apps on and, where the files text and the thumbnail container's licences were agreed before the code, file storage on; any other line, Ctrl-C or the input's end keeps the binding with those off (live stays on: binding is its opt-in) and prints `Cloud Connect features are off for this server. To turn them all on: asha --cloud all on`. The question records no agreement: each text is accepted by its own step before the code. Off a terminal it asks nothing, and stores them on only with `agree=<user name>` naming exactly the account bound; with the bare `agree`, or another name, it binds with them off, file storage and apps too, and says why: `Channels stay off: without a terminal they open only with agree=<user name>, naming the account just bound.` or `Channels stay off: agree=<name> does not name the account just bound.` (the lead's call on the security review of 2026-11-30, M1: a person talked into running `asha --login agree` and reading out the code must not open the channels to whoever entered it, so the question naming the account is never skipped where someone can answer it, and without a terminal the command must name the account itself). Either way it stores, in `cloud/channels.json`, the mode, the agreement (its text's number, the time, and `terminal` or `flag`) and the user, and ends `<user>'s browser can now read and write this server's channels. asha --logout undoes the binding.` or `<user>'s browser cannot read or write this server's channels: asha --cloud channels on opens them. asha --logout undoes the binding.` Where `channels` is not offered it writes no `channels.json`, and the channels stay off. Where the answer offers Cloud Connect 4's file storage as well (`artifacts: true`), it prints the files agreement after the channels' (`Storing files lets your SimplyAutonomous.AI account's signed-in browser see the files your agents return:` … `Press Enter to agree, or type no and press Enter to go on without storing files.`): Enter gives it, `agree` gives it off a terminal, and `no`, the input's end, or no terminal without `agree` declines it and binds without file storage, changing nothing else. Once the files agreement is given, and before it is stored, the thumbnail container's notice must be agreed as `--cloud artifacts on` describes (the licence agreement's R11): shown on stderr and asked with `yes` at a terminal, or agreed by `--accept-all-licenses`; not agreed — no terminal and no flag, an answer but `yes` — it binds without file storage and says `File storage stays off until the thumbnail container's licences are agreed: asha --cloud artifacts on shows them and switches it on.` Once bound it stores, in `cloud/artifacts.json`, the switch (on when agreed) and the agreement (its text's number, the time, and `terminal` or `flag`), or the switch off with no agreement.
- **`--logout`** asks the cloud to unbind this server (`Unbound: the SimplyAutonomous.AI cloud has removed this server.`, or `… had already removed this server.`), then removes the key, token and binding from this machine whether or not the cloud answered (`Removed this server's key, token and binding from this machine.`); when the cloud did not answer it says why, and that the server stays listed on the website until removed there or after 30 days without a check-in. Not bound: `This server is not bound to a SimplyAutonomous.AI account.` Exit `0` in each case. The key and token are removed first; if another process holds the binding's lock for more than about five seconds, it says `✗ the unbind is not finished: …, so the key and token may still be on this machine. Run asha --logout again.` and exits `1`. The module id `cloud` is the binding's: `--set-secret module=cloud` and `--uninstall-module id=cloud` are refused (exit `2`), and no module may use the id.
- **`--cloud status`** prints, bound, `bound to:`, `server name:`, `cloud:`, `token expires:`, `last check-in:` (`none yet`, `<time>, accepted`, `<time>, failed: <why>` or the clock's minutes off) and `next check-in:`; unbound, `This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.`; and when the cloud has unbound it or its token expired, `This server is no longer bound. Run asha --login to bind it again.` It never contacts the cloud. The binding, the relay's and the channels' and files' lines are read from files; the two machine lines below are read from this machine and from the running daemon, which `--cloud status` never starts. Bound, it then prints the relay's lines: `live:`, `telemetry:` and `sharing:` (`on`, or `off` with the command that turns it on), then `hardware:` (`on (notice 1)`, `off (asha --cloud hardware on turns it on)`, or `unreadable: <why>` for a `host-facts.json` that cannot be read, which makes the command exit `1`), and, once the daemon has reported, `relay:` (`standing by`, `in session`, `off`, or `off: this stage's relay is not enabled`), `open sessions:`, `doorbell:` (`subscribed <time>` or `not subscribed`) and, when the cloud's daily limit was reached, `limit reached:  <server|account|caller>, until <time>`, and a `shared with:` line for each account the last grants list names as an operator (Cloud Connect 5): `shared with:    <user name>, operator, user=c<31 hex>`, the daemon user its conversations carry on this machine; an account whose access the cloud ends by a notice leaves the list when the notice is acted on; before that, `relay:          not reported by the daemon yet`. Then, wherever the relay's lines are printed (bound and the relay offered, whether or not telemetry is on or the stage's relay is enabled: the figures are this machine's own, not what the website holds), come the machine's two: `memory:` (`<used> GiB used of <total> GiB`, each to two decimals) and `models in use:` (the catalogue ids, comma-separated, or `none`). The memory is read now, by the function the live session's telemetry sample uses: on a Mac `vm_stat`, where used is the wired, anonymous and compressed pages and the total is the machine's memory, and on any other platform Node's `os`; so it matches the Memory dial of the server's card on the website's console. The models are asked of the running daemon (`GET /v1/models-in-use`, with the control credential, bounded at 10 seconds): the models its agents need now — a model that is loaded and idle, held by no agent, is not in it, though a sample names every loaded model (R28 as amended 2026-12-06). Where the daemon cannot say, the line says why and names no model: `models in use:  unknown, the daemon is not running (asha --status reports whether it runs; asha --server starts it)` (and `unknown, the daemon is stopping (pid <n>)`) leave the exit code `0`; a daemon that could not be found or asked (`the daemon could not be asked (the reason is on stderr)`), refused (`the daemon answered HTTP <status>: <its words>`, as a daemon of an older build does that has no such route), did not answer (`the daemon did not answer within 10000 ms`, `the daemon could not be reached: <why>`) or answered what is no list of model ids is logged (`cli.cloud_status_models_failed`) and exits `1`. If the memory cannot be read, its line says `memory:         could not be read: <the command and why>`, no number is printed, the failure is logged by the reader (`resources.read_failed`), and the exit code is `1`. Last come the channels' lines: `channels:` (`on: this account's browser can read and write them`, `watch: this account's browser can read them, not write to them`, `off (asha --cloud channels on turns them on)`, or `off until agreed: …` for a mode stored without the current agreement), `agreement:` (`<time>, text <number>, at the terminal` or `with the word agree`, or `not agreed`; since 2026-12-21 the number is the stored text's as stored, so a 5 reads `text 5` and a stored 3 or 4, which still counts, reads as it is stored, and only a text that no longer counts adds `; not the current text 5, so channels stay off`; `docs/plans/server.md#fleet-readings` R12) and `website user:`, the user the website's messages are posted as (the stored one, else the login name converted), then what the daemon last reported of the website, from `ASHA_HOME/cloud/channel-status.json`, which only the daemon writes: `website:` (`<n> session(s) open, as of <time>` with a line under it for each, `caller <hash>, opened <time>`, or `no session open`; `not reported by the daemon yet` until the daemon has written the file for this binding) and `last action:` (`say|answer|stop by caller <hash> at <time>`, or `none from the website since the daemon started`). Then the files' two lines: `file storage:` (`on: returned files are copied to the website for 7 days`, `off (asha --cloud artifacts on turns it on)`, or `off until agreed (…)` for a switch stored without the current agreement) and `files agreed:` (`<time>, text <number>, at the terminal` or `with the word agree`, or `not agreed`). Remote inference's two lines (Cloud Connect 6) come right after the relay's: `inference:` (`on, at most <max> at once: <model>, <model>…`, or `off (asha --cloud inference on models=<id> turns it on)`) and `relayed:` (`<n> since the daemon started`, the requests the daemon relayed for a connector, or `not reported by the daemon yet`). The launch switch's line follows them: `apps:` (`on`, or `off (asha --cloud apps on turns it on)`; R64).
- **`--cloud all on [user=<id>] [agree[=<user name>]] [models=<id>[,<id>…] [max=<1-4>]]|off`** (`docs/plans/archive/cloud-connect-all.md` R1 to R5, since 2026-12-05; the owner: "there should be a single asha command to enable all permissions for cloud connect") runs, for `on`, what `live on`, `channels on` (with the same `user=` and `agree` words), `telemetry on`, `artifacts on` (with `agree` when given), `apps on`, `hardware on` (with `agree` when given) and `sharing on` run, in that order, by those commands' own functions: every text not yet agreed to is printed in full and accepted by its own step (Enter for the channels text, the account's question, Enter for the files text, `yes` for the thumbnail container's licences, Enter for the hardware notice), every agreement is stored as that command stores it, and `all` stores none itself. Telemetry follows channels because the channels text is the one that names the load figures: where that text is not stored agreed, its step leaves telemetry as it is and says `✗ telemetry is not turned on: the text that names it, the channels agreement, is not agreed to`. A step that fails does not stop the ones after it; Ctrl-C stops at once (exit `130`). Sharing is among them by the owner's answer of 2026-12-05 to `cloud-all-includes-sharing` ("Yes, all means all"): its six statements are printed before it takes effect, and it opens the server to nobody until an invitation is sent on the website; the question at the end of `--login` never turns it on. Remote inference is turned on too where `models=` names its models (with `max=` or without), by `inference on` with those words, last; no model is ever guessed, so without `models=` it is left as it is and, where it is off, the command says `Remote inference is left off, since it needs its models named: asha --cloud all on models=<id>[,<id>…] turns it on too.` It ends `✓ Every Cloud Connect feature is on for this server.` (exit `0`) or `Still off: <names>. Each has its own command; asha --cloud status shows them.` with the first failed step's exit code. `off` runs `inference off`, `sharing off`, `hardware off`, `apps off`, `artifacts off`, `channels off`, `telemetry off` and `live off`, asks nothing and ends `✓ Every Cloud Connect feature is off for this server.` Unbound, it says the server is not bound and exits `1`; any other word is a usage error, exit `2`.
- **`--cloud live on|off`** and **`--cloud telemetry on [agree]|off`** store the switch for this binding and say `Live is on for this server.` (or `off`, or `Telemetry is …`); the daemon reads it within 2 seconds, and `live` closes or opens the doorbell and every session at once and checks in. Unbound, each says `This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.` and exits `1`. Any other word after `--cloud` is a usage error, exit `2`. **A switch, `sharing` too, already at the value asked** stores nothing, prints nothing else and says `✓ live already on` (or `✓ telemetry already off`, …), exit `0` (the owner, 2026-12-01).

- **`--cloud telemetry on [agree]` on a server approved for text 3 or 4** (`docs/plans/server.md#fleet-readings` R12, since 2026-12-21; the owner's answer (a) to D-0008, 2026-12-20) renews it to text 5. The governing number is `channels.json`'s agreement where it holds this binding's channels, otherwise `host-facts.json`'s `usageText`; a stored 5 or 6 (6 at text 5's scope, FM-E06-S01-T07), or none, goes on as the switch's command always did. Otherwise it prints text 5 (the whole agreement where `channels.json` holds this binding's channels, else the six telemetry lines) and takes the agreement as `--cloud channels` takes its own: an empty line at a terminal or the word `agree` (`telemetry on agree`) off one. Agreed, it stores 5 where the number was kept and changes no other field there, turns telemetry on, and says `Telemetry is on with text 5: recent minutes and, for you alone while memory is low, program names.` (exit `0`). Ctrl-C (exit `130`) writes nothing; the input's end or any other line writes nothing and exits `1`; without a terminal and without `agree` it prints the text, writes nothing and exits `2`. At a terminal, the telemetry-only renewal (no channels stored) also prints `Press Enter to agree to text 5, or Ctrl-C to stop; nothing changes.` before waiting; the word `agree`, an unattended command and the channels agreement print no such line (D-0055 a, 2026-12-21). Until it is agreed the server keeps text 3 or 4's limits and sends nothing of text 5.
- **`--cloud sharing on|off`** (Cloud Connect 5, the web repository's plan cloud-connect-sharing, R13) stores the sharing switch for this binding; a binding starts with it off, `--login` never turns it on, and a `relay.json` written before it reads as off. `on` first prints six statements — who may open sessions, what an operator can send and, since 2026-12-16, use (the applications on this server that have an API of their own, and outside services at the owner's cost), what the agents can then do on this machine and at its cost, the two statements on who sees whose conversations, that the agents keep one working state for everyone, and what each person can notice of the others — then stores it and says `Sharing is on for this server.`; asked `on` when it is on already, it says `✓ sharing already on` and then the six statements (R213), storing nothing `off` says `Sharing is off for this server.` and `The daemon closes every operator's session within 5 seconds and checks in at once.` Within 2 seconds the daemon reads it: off, it closes every operator's session (the owner's stay open) and acts on no operator's ring; either change is checked in at once, the check-in carrying `sharing`. Unbound, each says the server is not bound and exits `1`. While it is on, an operator's ring is acted on only when the last grants list, at most 60 seconds old, names its account as `operator` (and never the owner's own); otherwise the daemon asks the cloud for a new list once, at most once in 10 seconds, and drops the ring if the list still does not name it. Operators hold at most seven of the eight sessions; the eighth is the owner's. A session that a revocation ends is closed, and that account's rings are dropped until a list asked for after the end names it again; the revoked account leaves `--cloud status`'s `shared with:` lines at once, without waiting for the next list. A session the daemon closes for a revocation, for sharing turned off or because the same account opened another in its place is first told so in one sealed frame, `host_bye`, with that reason (the web plan's R54), so the person's page shows it closed at once and does not read Live until its next renewal. An operator's messages and answers post as its own daemon user, `c` and the first 31 hexadecimal characters of its account's `cal`, never as the owner's; the daemon relays to an operator only the conversations the relay itself started for it, recorded in `ASHA_HOME/cloud/started-conversations.json` (0600, synced before any event of the conversation is sent, kept 15 days), so a conversation posted at the machine under that user is never shown on that person's website. Turning sharing off at the machine needs no request to the website; the website's own switch and invitations are described there.
- **`--cloud channels off|watch|on [user=<id>] [agree[=<user name>]]`** stores what this account's browser may do with this server's channels: `on` read and write, `watch` read only, `off` neither; the daemon's relay reads it within 2 seconds, in open sessions too. Turning down asks nothing. Turning up to a mode the stored agreement does not cover (none, or one for a text before text 3, the oldest that still counts) first asks the cloud with this server's own token (`POST /hosts/relay-token`) whether the stage allows channels for its account, and when it does not says so (`✗ this stage does not allow channels for this server's account, so nothing is changed`, or `✗ this stage's relay is not enabled, …`, or `✗ cannot ask the cloud whether this stage allows channels (<why>), …`, exit `1`); then prints the agreement and takes Enter, or `agree` or `agree=<user name>` off a terminal (without either, exit `2`), and stores the agreement. Raising the mode at all — to `watch` from `off`, to `on` from either, or past the stored agreement — then names the account the server is bound to, as `--login`'s second question does (the security review of 2026-11-30, M1), so an agreement stored with the channels left off opens nothing by itself: at a terminal it prints `This server is bound to <user>. If this is your own account, press Enter to let its browser read and write this server's channels; Ctrl-C changes nothing.` (`read` alone for `watch`), and Ctrl-C (exit `130`) or the input's end (exit `1`) changes nothing; off a terminal only `agree=<user name>` naming exactly that account goes on, and otherwise it says `✗ without a terminal, channels open only with agree=<user name>, naming the account this server is bound to, so nothing is changed` or `✗ agree=<name> does not name the account this server is bound to, so nothing is changed` (exit `2`). Keeping the same mode, with `user=<id>` or without, asks nothing; **asked for the mode already stored**, with the current agreement and the same user, it stores nothing and says `✓ channels already on` (`watch`, `off`), exit `0` (the owner, 2026-12-01) — a mode stored under an agreement text before text 3 is asked again, as above; a stored text 3 is not. `user=<id>` replaces the stored user, checked as `--login` checks it. It says `Channels are on for this server: its account's browser can read and write them.`, `Channels are watch-only for this server: …` or `Channels are off for this server.`, and never changes telemetry. Unbound, it says the server is not bound and exits `1`.
- **`--cloud inference on models=<id>[,<id>…] [max=<1-4>]|off`** (Cloud Connect 6, the web repository's plan cloud-connect-inference, R38) stores, for this binding, in `ASHA_HOME/cloud/inference.json` (0600), whether the server's own paired connector (`asha --connector`, on the owner's laptop) may use its models, which catalogue chat models it may use, and how many relayed requests may run at once across every session, `max`, 1 to 4, 2 by default. Remote inference is off until it is run; a file stored for another binding reads as off. `on` refuses, with exit `2` and nothing stored, an id that is not a chat model in the tree's catalogue or its packs (`✗ not a chat model in the catalogue: <id>, … (see the catalogue folder of the harness)`), a model named twice, `max` outside 1 to 4, and any other word; it says `Remote inference is on for this server: <models>, at most <max> requests at once.` and `The daemon reads it within 2 seconds.` Whether a model is installed and its licence agreed on this machine is checked by the daemon at each request, which answers 503 when it is not. `off` says `Remote inference is off for this server. The daemon closes every inference session within 5 seconds.` Unbound, either says the server is not bound and exits `1`. Only a session the cloud's mint signed as an inference session (one a paired connector rang) can use the models, and only the owner's; nothing in it reaches a channel, an agent or a file, and the daemon logs for each request only `cloud.inference_request`'s counts, never its text.
- **`--cloud apps on|off`** (`docs/plans/archive/applications.md#v1-requirements`, R64, since 2026-12-03) stores, for this binding, in `ASHA_HOME/cloud/apps.json` (`{hostId, on}`, `0600`), whether an application opened in the website's console may start its own team on this server; a missing file, or one stored for another binding, reads as off, and a `--login` that printed its line stores it on. `on` says `Applications you open in the website may now start their own teams on this server.` and then, since T11 of `docs/plans/chat.md` Part 2 (R213), the approved notice's `use` row and its sentence on outside services, in the notice's own words (`NOTICE_USE_ROW`, `NOTICE_OUTSIDE_SERVICES` in `channel-settings.ts`, which the notice itself is built from), so an owner who agreed before those words were added is told them; `--cloud status` prints the same lines after its `apps:` line; `off` says `Applications you open in the website can no longer start teams or be used from the website on this server; within 2 seconds the daemon ends every website key, code and call to them.` The daemon's relay reads it at every launch request, so `off` refuses the next one `switch-off`, and at its 2 s tick, when `off` ends every website session's key, opening code and proof and every call under them, a write in flight told it may already have been done ([the cloud relay](../architecture/cloud-relay.md#app-requests)). Unbound, it says the server is not bound and exits `1`; any other word is a usage error, exit `2`. The switch is not in `asha --help`'s list yet; `--cloud`'s own usage error names it.
- **`--cloud hardware on [agree]|off`** (`docs/plans/server.md#hardware-switch`, since 2026-12-19; the owner's `hardware-sharing-off-switch`, answered keep-off) stores, in `ASHA_HOME/cloud/host-facts.json` (`0600`, `{hostId, notice, usageText}`), whether this binding's check-ins carry the machine's description: `notice` is the hardware notice's number (1) when its owner agreed and `null` otherwise, and the daemon reads the file at each check-in, so neither verb needs the daemon restarted. `on` prints the same notice `--login` prints and takes the agreement as `artifacts on` does, before anything is written: the word `agree`; Enter at a terminal (any other line, or the input's end, says `Not agreed, so nothing is changed: hardware stays off. To turn it on: asha --cloud hardware on`, exit `1`); Ctrl-C ends it with nothing written (exit `130`); without a terminal and without the word, it says on stderr `Hardware stays off: the notice above cannot be agreed to without a terminal. To agree without one: asha --cloud hardware on agree` and exits `2`. Agreed, it writes `notice: 1` with the stored `usageText` kept (`null` where none), says that hardware is on and, as `--cloud status` knows it, `Next check-in: <time>.` or `Next check-in: when the daemon next starts.`; no message is sent to a running daemon to check in sooner. `off` asks nothing, writes `notice: null` with the stored `usageText` kept (and, where there is no record, records the no, so `--login` does not ask), says `Hardware is off for this server: no check-in carries its details. The website stops showing the details at the next check-in.` and the next check-in. Asked for what already holds it says `✓ hardware already on` (or `off`) and writes nothing, exit `0`. Neither changes another switch, `relay.json`, `channels.json` or the binding. Unbound, it says so and exits `1`; a `host-facts.json` that is not what asha writes is reported as `✗ <why>` and never overwritten, exit `1`; any other word is a usage error, exit `2`.

- **`--connector pair|serve|key|status|forget`** (Cloud Connect 6, the web repository's plan cloud-connect-inference, R26, R35, R42–R50, R54) runs on the person's own computer, never starts the daemon or the VM, and works on the connector's one file, `ASHA_HOME/connector/connector.json`: 0600 in a 0700 folder, written whole by rename, holding the cloud's address, the connector's id, the paired server's id, name and public key, the connector's Ed25519 private key, its token and expiry, and the SHA-256 of the local key (never the key). A file or folder whose mode lets another user read it is refused before any verb acts (`✗ <path> has mode 644, which lets another user read it: …`, exit `1`), as is a file not of that shape. `key` makes a new local key, `asha-` and 43 base64url characters of 32 random bytes, stores its hash in place of the old one's and prints it once with the base URL `http://127.0.0.1:11473/v1`; with nothing paired it exits `1`. `status` prints `paired with:`, `cloud:`, `connector id:`, `token expires:` and `base URL:`, or `No connector is paired on this computer.` `forget` asks the cloud to delete the connector's record (`POST /hosts/connector/forget`, with `Authorization: Connector <token>` and the request signature of the connector's key, bounded at 10 seconds) and only then removes the file; a cloud that had already revoked it counts as done, and any other failure keeps the file, says so and exits `1`. `pair [cloud=<address>] [no-browser]` refuses, with exit `2` and naming `asha --connector forget`, while `connector.json` exists; otherwise it makes a new Ed25519 key pair and runs binding's device flow with `kind: "connector"`: the address and code shown (in the browser on a Mac outside SSH, else printed with a QR code), the person confirming the code in the console, choosing which of their own servers this computer may reach and approving the email, then `bind/poll` at the cloud's interval (5 to 60 seconds, lengthened by `slow_down`, an hour at most). On approval it writes `connector.json` and prints `Paired with <server>.` and the local key once with the base URL; an expired code or a refusal exits `1` with nothing written. `serve [port=<n>]` listens on `127.0.0.1` only, on 11473 unless `port=` names another, until Ctrl-C; a port in use exits `1` with `✗ port <n> is in use on 127.0.0.1: name another with port=<n>`. It answers `POST /v1/chat/completions` and `GET /v1/models` for a request with the local key as `Authorization: Bearer`, no `Origin` and a loopback `Host`, and carries each to the paired server in a Cloud Connect 2 session it opens on the first request: the session's tab token from `POST /hosts/{id}/session` with the connector token, a P-256 key pair of its own, the ring, and the server's `hello` verified against the key the record was paired with; three starts that fail, each bounded at 26 seconds (its two mint calls at 10 each and the `hello` at 6), answer 503 `server_not_responding` with `Retry-After: 5`, and it rings at most 3 times a minute, answering 503 at once with the seconds until it may ring again when it cannot. The mint's refusals are answered as they come: 401 `connector_revoked` (naming `asha --connector pair`), 429 `capped` with when it resumes, 503 `relay_off` and 503 `connectors_off`; an `inf_state` saying remote inference is off, 503 `inference_off`. A request travels as `inf_req` and `inf_part` pieces of 98,304 bytes, each frame leaving only when its kind's rate allows; its answer is written as its `inf_out` items arrive, a request with no item for 150 seconds ends 504 `server_timeout` (an error event once its head has gone) and the tool hanging up sends `inf_cancel` at once. The session heartbeats every 60 seconds, renews its tab token at 240, says `bye` 600 seconds after the last request ended, and after a lost session the next one names it as `replaces`. A session lost (its connection dropped, the server silent for 90 seconds, a renewal that failed with no known answer, a publish refused but for `capped`, or frames failing or flooding) carries each request none of whose frames had yet gone to AppSync to a new session opened at once, at most twice; a request any frame of which had gone may have reached the server, so it is answered 502 `session_lost` and never sent twice. The connector token is renewed (`POST /hosts/connector/renew`) when it has under 7 days left. The connector's log, `ASHA_HOME/connector/connector.log`, holds for each request only its id, model, status, duration and bytes each way, never its text; and each session's open (`connector.session_opened`, with the session it replaces), loss (`connector.session_lost`, warn) or other end (`connector.session_ended`), each with why, the close's code, ms since it opened and since the server was last heard, and how many requests were answered and carried on, each request carried (`connector.request_moved`), and each connection's open, close and loss as the relay logs them (`cloud.relay_connection_*`, `socket` `connector`). A session is named by the first 12 hex digits of its id's SHA-256, never the id.

- **`--cloud artifacts on [agree]|off`** (Cloud Connect 4) switches file storage for this server: while it is on, with the stage allowing it, channels `on` or `watch` and the current files agreement stored, the daemon copies each file an agent returns in a conversation it relays to the website, where it is kept 7 days; it stops within 5 seconds of any of these ending, abandoning an upload in flight. A file's bytes, and its thumbnail's, go in one HTTPS `PUT` only to the one bucket host the cloud's last relay-token answer names for the stage (`bucket`), compared exactly with no port or credentials: an address on any other host, another account's bucket of the same shape among them, is refused before a byte is sent (a failed try, `file_not_bucket`, and the log names the host it gave and the host pinned, never the address), and while no answer has named a bucket nothing is uploaded (`file_no_bucket`). **Through a proxy** (added 2026-11-30): where the daemon's environment names one in `https_proxy` (or `HTTPS_PROXY`), the `PUT` goes through that proxy's `CONNECT` tunnel to the bucket's own name and port, with TLS made inside the tunnel for that name, so the proxy sees the host and never the bytes or the address; `no_proxy` (or `NO_PROXY`) names hosts that go straight, as curl reads it (`*`, a host, or a domain with or without a leading dot, each with an optional port). Only an `http://` proxy is taken, with any credentials in its address sent as `Proxy-Authorization`; any other value stops the upload with the variable's name. The `CONNECT` is bounded at 30 s, and a proxy that refuses it or never answers fails the `PUT` like any other network failure. The daemon's other calls to the cloud do not use the proxy yet (debt D301). `off` asks nothing and says `File storage is off for this server: no new file is copied to the website.` **Asked for what already holds** — `off` where it is off, or `on` where it is on with the current files agreement and no thumbnail notice outstanding — it stores nothing and says `✓ file storage already off` (or `on`), exit `0` (the owner, 2026-12-01). `on` with the current agreement stored says `File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.`; without it, it first asks the cloud with this server's own token whether the stage allows channels and file storage for its account (`✗ this stage does not allow file storage for this server's account, so nothing is changed`, exit `1`), then prints the files agreement and takes Enter, or `agree` off a terminal (without it, exit `2`; any other answer at a terminal changes nothing, exit `1`). Before the switch is stored on, in either case, the thumbnail container's notice must be in the home's licence agreement (the licence agreement's R11): the container makes each returned image's thumbnail with the sharp image library, whose libvips brings the LGPL-3.0, the Mozilla Public License 1.1 and the Alliance for Open Media Patent License 1.0 the owner admitted for it alone. Where it is not agreed, `on` shows it on stderr under `Switching on file storage needs your agreement to these model licences and pack notices:` — every known item in a home that has never agreed, else the notice alone — and asks `Type yes to agree to these licences and switch file storage on: `; `--accept-all-licenses` agrees without asking, and with neither a terminal nor the flag it says `✗ licences not agreed: run this at a terminal to agree, or add --accept-all-licenses.` (exit `1`). Any answer but `yes` says `✗ licences not agreed: file storage is not switched on.` (exit `1`) and stores nothing, not even the files agreement. Unbound, it says the server is not bound and exits `1`.

| `--login` says | When | What to do |
|---|---|---|
| `The code expired before it was confirmed.` / `The approval email was not used in time.`, then `Press Enter for a new code.` | the code or the approval timed out, at a terminal | Enter; after three expired codes it stops: `✗ 3 codes expired. Run asha --login again.`, exit `1` |
| the same line, then `Run asha --login again.` | off a terminal | run it again; exit `3` |
| `This account has reached its limit of 20 servers. Remove one on the website first.` | the account has 20 servers | remove one on the website, then Enter for a new code (off a terminal, exit `3`) |
| `Cannot reach the SimplyAutonomous.AI cloud; trying again…` | no answer, or the cloud cannot answer now | wait: retried every 2 s doubling to 30 s; after 2 minutes Enter keeps trying, or off a terminal `✗ …, for 2 minutes. Run asha --login again.`, exit `1` |
| `This machine's clock is <n> minutes off. Set the clock and it will connect.` | the cloud refused the clock | set the clock; the poll goes on with the cloud's time |
| `✓ already bound to <user>. To bind another account: asha --logout, then asha --login.` | already bound | nothing; exit `0`, the binding kept. To bind another account, `asha --logout`, then `asha --login` |
| `✗ the cloud did not finish the binding within an hour. Run asha --login again.` | the cloud never ended the attempt | run it again; exit `1` |
| `✗ <the secret store's refusal>` | `ASHA_HOME` is inside a git work tree | use a home outside one; exit `1` |

**The check-in.** A bound daemon checks in at its start and then at the interval the cloud's last answer gave — about once an hour while the machine or its owner's website page was used in the last day, every 4 hours otherwise — with no random delay. It sends exactly the version, build, platform, uptime, state, whether the machine was used in the last 24 hours and `sharing`. The state is the relay's: `listening` while live is on (the doorbell is held, with or without a session open); `off` while live is off, while the stage's relay is off (the relay-token mint answered 404), and in a check-in built before the relay has read its stored switches (the first one can go out so, and the relay then asks for one more at once when its state differs); never `idle`, which is only what a check-in reports when the loop runs with no relay beside it, and the daemon always starts one. `sharing` is `true` once `asha --cloud sharing on` has been run for this binding and `false` otherwise, and is in every check-in; a change of live or of sharing at the machine is checked in at once. A failure is retried after 60 s, doubling, never past the last interval, and every 4 hours after a day without an answer; a clock the cloud refuses is corrected and tried once more at once. A cloud that answers `unbound` or `expired` ends the check-ins and the binding's key and token. A check-in is not the daemon's activity: it never keeps an idle daemon from [exiting](#env). Its records are in [the logs](../architecture/index.md#logs).

### `--help` <span class="badge built">built</span> {#help}

Prints the [usage](#synopsis) to stdout and exits `0`; only as the sole argument.

### `--verbose` <span class="badge built">built</span> {#verbose}

Every command accepts it, anywhere on the line, and it adds the `›` progress lines on stderr: the steps of bringing an agent online, the posted message with your user ID, each file attached (`attached <path> (<n> bytes)`, [files](#files)), agents' `status` and `internal` messages, agents leaving, the `--watch` banner, `› started the asha daemon …` when a command starts the daemon, and the models' output as it is generated ([deltas](#deltas)). It changes nothing on stdout and no exit code.

*Changed 2026-09-28 (the owner's answer of 2026-09-27, `docs/plans/archive/cli-interactive.md`):* until then progress was printed by default and `--quiet` hid it. asha is now quiet by default, and `--quiet` is refused wherever it appears, exit `2`, before any daemon is found or started: `--quiet is gone: asha is quiet by default; add --verbose for progress`, a blank line, and the usage — so a script that passes it learns of the change instead of quietly getting something else.

## stdout and stderr {#streams}

**stdout carries the result. stderr carries what you must see — `✗` errors, `⚠` warnings (a stopping daemon's `⚠ the asha daemon (pid <pid>) is stopping; waiting for it to stop` among them, [finding the daemon](#daemon)), the notices about a stale `daemon.json`, usage errors, `› your login name "<name>" is sent as user ID "<id>"` when the login name had to be converted ([`user=`](#message)), a resuming launch's `› resuming your message from <savedAt>` ([`--launch`](#launch)), and the harness's own `⚠` lines ([saved state](#state)) — and, only with [`--verbose`](#verbose), the `›` progress.** *(Corrected 2026-09-29: this said the `›` lines were printed only with `--verbose`, false once the login-name ID line was built.)*

| Command | stdout | stderr |
|---|---|---|
| message | the text of each reply (including the harness's no-answer reply); a `file: <path> (<n> bytes, sha256 <hex>)` line per file an agent returned, after its reply | `⚠` build warning, the cloud `⚠` line, `✗` errors (a refused `file=` included), usage errors, the login-name ID line (without `user=`, a converted name only); `›` progress and the `attached` lines with `--verbose`; `? <handle> is waiting for your answer: asha … conversation=<id> message="…"` after an ask ([`conversation=`](#message)) |
| `--interactive` | each reply, or with `/watch on` the channel view; a `file:` line per returned file | the prompt (a terminal only), `⚠ not attached …` and the cloud `⚠` line, `watching the channel` / `replies only`, unknown commands, `⚠` (once per daemon build in a session), `✗`, the login-name ID line once before the first prompt; `›` progress with `--verbose` |
| `--launch` | the new handle; a resuming launch's re-sent replies | `⚠` (the cloud line when a cloud-granted agent joins a channel whose space holds files), `✗`, `› resuming your message from <savedAt>` always; `›` progress with `--verbose` |
| `--create-vm` | `asha's VM is created: cpus <n>, memory <GiB> GiB, disk <GiB> GiB` | `✗`, usage errors |
| `--set-folder`, `--unset-folder` | `folder of recipe <id> set: <path>` (or `team`), `… removed` | `✗`, usage errors |
| `--set-data-folder`, `--unset-data-folder` | `data folder of team <id> set: <path>`, `… removed` | `✗`, usage errors |
| `--list-state`, `--reset-state` | the listing; `removed …`, `erased …`, `no memory of …`, `kept …` | `✗`, the confirmation prompt (a terminal only) |
| `--watch` | one line per channel event; `  file <name> (<n> bytes, sha256 <hex>)` after a reply with files | `⚠`, `✗`; the `› watching …` line and the models' output with `--verbose` |
| `--start` | `asha is running (pid …, version …)` | `⚠` build warning, `✗` if it could not start; `›` the start with `--verbose` |
| `--install-service`, `--uninstall-service`, `--restart` | what was done, and the line before a password is asked for ([the service](#service)) | `✗`, `⚠` settings the service will not have, `sudo`'s own prompt, the log record of a failed step as a JSON line |
| `--status` | `running: …` and agent lines, `stopping (pid …)`, or `not running` | `⚠` build warning |
| `--stop` | `stopped (pid …)` or `not running` | `✗` if it will not stop |
| `--portal` | `portal: http://127.0.0.1:<port>/` | `✗` if no browser could be opened; the login-name ID line (without `user=`, a converted name only); `›` progress with `--verbose` |
| `--server` | the `serving on …` banner | every log record as a JSON line |
| `--login` | the server's name, the address and code (and a QR code without a browser), each prompt, `Bound to <user>.` | `✗` errors, usage errors; `›` the cloud's failures while it retries, with `--verbose` |
| `--logout`, `--cloud status` | what was unbound and removed; the status lines, with `--cloud status`' `memory:` and `models in use:` | `⚠` an unreadable binding, the build warning of a daemon of another build, `✗` a daemon file that cannot be read or a credential refused, a daemon log record (`cli.cloud_status_models_failed`, `resources.read_failed`) as a JSON line, usage errors |
| `--help` | the usage | — |

`reply=$(./asha message="…")` captures only the answer ([guide](guide.md#quiet)).

**Control characters on a terminal.** When stdout or stderr is a terminal, every C0 or C1 control character and DEL (U+0000–U+001F, U+007F–U+009F) except line feed and tab in what the CLI prints there is printed as `�` (U+FFFD), so a model's reply or another user's message cannot move the cursor, retitle the window or set the clipboard (OSC 52). Output to a pipe or a file is byte for byte (`scrubControl` in [commands.ts](../../src/cli/commands.ts)).

## Exit codes {#exit-codes}

`EXIT` in [commands.ts](../../src/cli/commands.ts): `{ ok: 0, failed: 1, usage: 2, interrupted: 130 }`. `--verbose` changes none of them.

| Code | Meaning |
|---|---|
| `0` | Success, per command above. |
| `1` | Any failure above, or an uncaught error (a rejected top-level await; checked on Node 22.13.1, and on 24.22.3 on 2026-11-30). |
| `2` | Malformed; nothing sent. |
| `75` | `--server` started by launchd, after [`--restart`](#service): launchd starts it again. No command you type exits with it. |
| `3` | `--login` off a terminal when the code or the approval expired: run it again ([Cloud Connect](#cloud)). |
| `130` | Ctrl-C in an [interactive session](#interactive) (128 + SIGINT, the usual code for an interrupt). |

## Finding and starting the daemon {#daemon}

A message (and each message of a session), `/watch on`, `--launch`, `--watch` and [`--start`](#start), which does nothing else, start one if needed; `--status` and `--stop` only look. With [the service](#service) installed launchd starts it: `--start` asks launchd to, and the others only wait for it.

![The find-or-start decision: `findDaemon` and `startServer` in [src/cli/commands.ts](../../src/cli/commands.ts), `spawnServer` in [process-context.ts](../../src/cli/process-context.ts).](daemon-discovery.svg)

**Finding** (`findDaemon`, with `parseDaemonFile`):

1. Read `<home>/daemon.json` (`DaemonFile`: `{pid, port, credential}`, and `stopping: true` while the daemon stops; mode `0600`). No file: not running. A file saying `stopping: true` is a **stopping** daemon when its `pid` is alive and is an asha daemon — `ps -o command= -p <pid>` (2,000 ms bound) ends with `/dist/src/cli/main.js --server` — and not running otherwise (a crash or a reboot that left the file, its pid dead or reused); the health is not asked. A `stopping` that is not exactly `true` makes the file unreadable (below). A file that is not JSON, whose `pid` or `port` is missing or mistyped, or whose `credential` is present but not a non-empty printable string, fails every command, exit `1`, never read as "not running": `✗ <home>/daemon.json cannot be read as a daemon file: <what is wrong>. If no asha daemon is running for this home, remove it.`
2. `GET http://127.0.0.1:<port>/v1/health` with `Authorization: Bearer <credential>`, within 3 s (a `HealthResponse`). The CLI sends the credential this way on every request it makes ([the two APIs](../architecture/index.md#apis)).
3. A `401` from a port whose file names a dead `pid` means the daemon crashed and another server took its port: `(daemon file names pid <pid>, which is not running; port <port> now belongs to another server)`, once per command or interactive session however often a start polls the file, as the note in 4 is (`notedStalePorts`, by the file's port: a stale file is noted once, whichever note it earns first), and the CLI goes on as if no daemon ran (a message starts one). A `401` with the `pid` alive means a daemon answers but the file is not its own. It fails, exit `1`, and starts nothing (a second daemon would only meet the held lock): `✗ the daemon on port <port> refused the credential in <home>/daemon.json (HTTP 401), so that file is not this daemon's. If no asha daemon is running for this home, remove the file.`
4. No answer prints `(daemon file names port <port>, which did not answer: <error>)`, once per command or interactive session however often a start polls the file (`notedStalePorts`); that or another non-2xx counts as not running — but a `503` with `reason: 'stopping'` from a live asha daemon (checked as in 1) is a **stopping** daemon: one that began to stop before it rewrote its file.
5. A different build prints the [`⚠` warning](#status), with or without `--verbose`, once per build in a command or an interactive session; a daemon too old to say shows `unknown, from before builds were tracked`.

**A stopping daemon** (since 2026-10-03, `docs/plans/archive/debt-paydown.md` R16; D21, now paid): `--status` prints `stopping (pid <pid>)`, exit `1`; `--stop` sends nothing and waits ([`--stop`](#stop)); every other command prints `⚠ the asha daemon (pid <pid>) is stopping; waiting for it to stop` on stderr, with or without `--verbose`, polls its pid every 200 ms up to 2,250 s (the daemon's slowest clean stop, `SERVER_STOP_MS`), then goes on as if no daemon ran — a command that starts one starts one; past 2,250 s: `✗ the asha daemon (pid <pid>) was still stopping after 2250000 ms; see <home>/logs/daemon.jsonl, and if no asha daemon runs for this home, remove <home>/daemon.json`, exit `1` (`findDaemonAfterStop` in [commands.ts](../../src/cli/commands.ts)). A start's own poll treats a stopping daemon as not yet up. Before this, a stopping daemon read as absent: `--status` said `not running`, and a message started a second daemon, which then met the held lock. An older CLI meeting a newer daemon ignores `stopping` and reads the `503` as absent, as before.

**A daemon from before credentials** wrote `{pid, port}` with no `credential`. Its health is asked without one; if it answers, every command but `--stop` fails, exit `1`: `✗ the running daemon (pid <pid>, port <port>) predates credentials: it serves its API to any local process. Run asha --stop to replace it with this build.` `--stop` stops it as before (`SIGTERM`, then `stopped (pid …)`).

**Starting** (`startServer`, `spawnServer`):

1. Spawn `node dist/src/cli/main.js --server`, detached, stdin ignored, output to `<home>/logs/server.log`.
2. With `--verbose`, print `› started the asha daemon (pid <pid>); log: <home>/logs/server.log` (the owner's answer of 2026-09-27: announced only with `--verbose`).
3. Look every 200 ms, up to 20 s.
4. If it dies, look once more (another CLI may have won); otherwise `✗ the daemon exited during startup; see <server.log>`, exit `1`.
5. After 20 s: `✗ the daemon did not answer within 20000 ms; see <server.log>`, exit `1`.

## A conversation, end to end {#flow}

![Each stream line is a `ConversationEvent` ([protocol.ts](../../src/shared/protocol.ts)). The daemon's `conversation` ([src/daemon/server.ts](../../src/daemon/server.ts)) closes only on `error`; the CLI hangs up. `--launch` (`POST /v1/agents`) and `--watch` (`GET /v1/channel`) work alike.](conversation-flow.svg)

## Environment and files {#env}

Read by `harnessPaths` in [src/shared/paths.ts](../../src/shared/paths.ts); empty is unset — but for the two lifetime variables, which `asha --server` reads (`lifetimeFrom` in [commands.ts](../../src/cli/commands.ts)) and refuses unless each is a positive whole number (and `ASHA_EXIT_WITH_PID` a process of this user running now): `✗ ASHA_MODEL_IDLE_MS="0" is not a positive whole number`, exit `1`, before anything starts. A started daemon inherits the CLI's whole environment, unchanged. `ASHA_IDLE_EXIT_MS` is removed (the owner, 2026-12-05: *"The server should never stop itself because it is idle"*): set to anything, empty included, `asha --server` refuses it the same way — `✗ ASHA_IDLE_EXIT_MS is removed: the daemon never stops itself for idleness; unset it (it is set to "1800000")` — so a daemon a command starts with it set exits during startup, its log naming it.

| Variable | Default | What it changes |
|---|---|---|
| `ASHA_HOME` | `~/.simplyautonomous/harness` | State, including `daemon.json`; one daemon per home. Created `0700` when it does not exist. |
| `ASHA_MODELS_DIR` | `<home>/models` | The model cache; shareable. |
| `ASHA_MODEL_IDLE_MS` | `900000` (15 minutes) | Read by `asha --server`: a model server no call has used for this long is stopped, and started again by the next call that needs it ([idle unload](../architecture/models.md#idle)). |
| `ASHA_EXIT_WITH_PID` | unset | Read by `asha --server`: the daemon stops within 5 s of that process ending. The test suites set it to their own process. |

`ASHA_URL`, `ASHA_AGENT_TOKEN` and `TZ` (`AgentEnv` in [protocol.ts](../../src/shared/protocol.ts)) are set on agent containers only; `TZ` is the host's own zone. Files under the home (`daemon.json`, `daemon.lock`, `model-server.key`, `users.json`, `service-starts`, `service-gave-up`, `logs/server.log`, `logs/daemon.jsonl`, `logs/agents/`, `staging/`, `models/`) are listed in [Deployments](../deployments/index.md#state); Cloud Connect's `cloud/` and `secrets/cloud.json`, present only while bound, in [Architecture](../architecture/index.md#state).

## Time bounds {#bounds}

Every wait is bounded (PRINCIPLES §11): [process-context.ts](../../src/cli/process-context.ts) (`timing`) and [commands.ts](../../src/cli/commands.ts); every stream the CLI follows goes quiet for at most its bound through one `idleAbort` ([idle-abort.ts](../../src/cli/idle-abort.ts)). A started daemon answering and a daemon exiting are polled, every `pollMs` (`sleep`), until the bound has passed on the CLI's clock (`now`); the other bounds are timers.

| Bound | Value | Where |
|---|---|---|
| Health check on a daemon | 3 s | `HEALTH_TIMEOUT_MS` |
| A started daemon answering | 20 s | `timing.serverStartMs` |
| The service's daemon answering, after `--install-service`, `--start` or `--restart` | 30 s: the line above, and launchd's 10 s between two starts | `serviceServer` in [service.ts](../../src/cli/service.ts) |
| A step waiting for the administrator password | said after 300 s (`⚠ still waiting for sudo …`), and waited for: Ctrl-C ends it. `sudo` itself never gives up, and one killed at its prompt would leave the terminal without its echo | `SUDO_MS` |
| `--stop` waiting for a daemon launchd is starting | 90 s | `STARTING_MS` |
| Exit after `--stop` | 2,250 s (90 s until `docs/plans/archive/film-crew.md` decision 86, 2026-11-18) | `timing.serverStopMs` |
| Stream silence | 60 s, reset by every line | `timing.streamIdleMs` |
| Poll interval | 200 ms | `timing.pollMs` |
| Heartbeat on open streams | 10 s | `heartbeatMs`, passed by `server` |
| One agent model call | 2,220 s (60 s until decision 86) | `chatTimeoutMs`, passed by `server` |
| An upload's answer ([files](#files)) | 260 s: the daemon answers within 240 s — at most 60 s waiting for the space, then the measurement, the copy and a rollback, at most 60 s each — and the CLI waits 20 s more | `timing.uploadAnswerMs` (`UPLOAD_ANSWER_MS` in [src/shared/timing.ts](../../src/shared/timing.ts)) |
| A returned file's download | 30 s without a byte | `timing.downloadIdleMs` (`DOWNLOAD_IDLE_MS`) |
| `open`, for `--portal` | 10 s, then killed | `PORTAL_OPEN_MS` |

The bounds the [portal](../portal/index.md#failures)'s page waits with are these, from one module both import: [`src/shared/timing.ts`](../../src/shared/timing.ts) (`HEALTH_TIMEOUT_MS`, `STREAM_IDLE_MS`, `UPLOAD_ANSWER_MS`, `DOWNLOAD_IDLE_MS`, `SERVER_STOP_MS`).

Heartbeats keep a 5 GB first download (78 s in the [guide](guide.md#one-agent)) under the idle bound.

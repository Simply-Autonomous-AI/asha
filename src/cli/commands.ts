// The `asha` commands. Everything the process touches — output, environment,
// fetch, the daemon starter, spawning, signals, the process table, the file
// system a session's command word is checked against, the clock its polls read
// — is injected, so each command's exit code and output are unit-testable. The
// streams' silence bounds are the global timers, which the tests fake.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { DaemonDependencies, RunningDaemon, StartDaemonProps } from '../daemon/compose.js';
import { MODEL_IDLE_UNLOAD_MS, type LifetimeOptions } from '../daemon/lifetime.js';
import type { Logger } from '../daemon/log.js';
import { ServiceStarts } from '../daemon/service-starts.js';
import { portalFolders } from '../daemon/portal/index.js';
import { timerSchedule } from '../daemon/refusal-log/index.js';
import { withTimeout } from '../shared/abort.js';
import { present } from '../shared/assert-present.js';
import { harnessPaths, type HarnessPaths } from '../shared/paths.js';
import {
  isWorkflow,
  workflowChannel,
  workflowInstallingLine,
  workflowStaysLine,
  type WorkflowsResponse,
} from '../shared/workflow.js';
import { acceptAllLicencesCommand } from './accept-licences.js';
import type { OpenAttachment } from './attach.js';
import { idleAbort, type IdleAbort } from './idle-abort.js';
import { interactive, type CliInput, type InteractiveSession } from './interactive.js';
import { LicencesRefused, withLicences, type AskYes } from './licences.js';
import { notesCommand } from './notes.js';
import { listState, resetState } from './state.js';
import { transcriptCommand } from './transcript.js';
import { setDataFolderCommand, setFolderCommand, unsetDataFolderCommand, unsetFolderCommand } from './folders.js';
import { cancelJobCommand, resourcesCommand } from './jobs.js';
import {
  installServiceCommand,
  restartCommand,
  serviceInstalled,
  serviceStarting,
  serviceStatusLines,
  startService,
  uninstallServiceCommand,
} from './service.js';
import { SUPERVISOR_ENV, type ServiceHost } from './service-job.js';
import { setTenantCommand, unsetTenantCommand } from './tenants.js';
import { createVmCommand, resizeVmCommand } from './vm.js';
import { cloudCommand, loginCommand, logoutCommand } from './login.js';
import { connectorCommand } from './connector.js';
import {
  approveCommand,
  enableCommand,
  ensureTreeModulesBeforeStart,
  installCommand,
  setSecretCommand,
  uninstallCommand,
} from './modules.js';
import {
  pathContext,
  prepareSpace,
  readMessageFiles,
  saveReturned,
  upload,
  withinBounds,
  type AttachRequest,
} from './files.js';
import { defaultUserOf } from './default-user.js';
import type { ShutdownSignal, ShutdownSignals } from './signals.js';
import {
  AGENT_CHAT_TIMEOUT_MS,
  userIdProblem,
  budgetOfText,
  NAME_PATTERN,
  DEFAULT_CHANNEL,
  Routes,
  type ConversationBudgetRequest,
  type ConversationEvent,
  type ConversationRequest,
  type DaemonFile,
  type HealthResponse,
  type ChannelStopEvent,
  type LaunchEvent,
  type ReturnedFile,
  type TelemetryResponse,
  type WatchEvent,
  rungsProblem,
  type LaunchRungs,
  type AppOpenResponse,
  type AppsResponse,
} from '../shared/protocol.js';
import { APP_SLUG_PATTERN } from '../shared/modules.js';
import { defaultRecipient, EVERYONE, type RecipientCandidate } from '../shared/recipient.js';
import { SSE_CONTENT_TYPE, sseEvents } from '../shared/sse.js';
import {
  CONVERSATION_CLOSED,
  ChannelStopPrinter,
  ConversationTracker,
  DeltaPrinter,
  EXIT,
  LAUNCH_CLOSED,
  LaunchPrinter,
  WATCH_CLOSED,
  WatchPrinter,
  attachedLine,
  cloudWarning,
  daemonRefusedLine,
  errorLine,
  licencesRefusalOf,
  noAgentOnChannelLine,
  returnedFiles,
  silenceLine,
  stillRunningLine,
} from '../shared/lines.js';
import { statusLines } from '../shared/state-lines.js';
import { HEALTH_TIMEOUT_MS } from '../shared/timing.js';

// The lines and the rule that settles a conversation are shared with the portal's page (docs/plans/archive/portal.md R15):
// exported from here too, for the CLI's own modules and tests.
export { ConversationTracker, DeltaPrinter, EXIT, formatWatchEvent } from '../shared/lines.js';
export { sseEvents } from '../shared/sse.js';

export interface CliContext {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly fetch: typeof fetch;
  /** Repo root and version of this installation. */
  readonly root: string;
  readonly version: string;
  /** Fingerprint of this installation's compiled code (src/shared/build.ts). */
  readonly build: string;
  readonly pid: number;
  readonly startDaemon: (props: StartDaemonProps) => Promise<RunningDaemon>;
  readonly createLogger: (paths: HarnessPaths) => Logger;
  readonly dependencies: (paths: HarnessPaths, logger: Logger) => DaemonDependencies;
  /** Subscribes to every SIGINT, SIGTERM and SIGHUP until unsubscribed (signals.ts). */
  readonly shutdownSignals: ShutdownSignals;
  /**
   * Once `--server`'s daemon has stopped: a process still held by a handle past EXIT_HOLD_MS logs what holds it and
   * exits (src/daemon/exit-hold.ts).
   */
  readonly exitWhenHeld: (logger: Logger) => void;
  /** Starts `asha --server` detached, with `env` as its environment, output to the server log. Returns its pid. */
  readonly spawnServer: (paths: HarnessPaths, env: NodeJS.ProcessEnv) => Promise<number>;
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly isAlive: (pid: number) => boolean;
  /**
   * Whether a process of this user runs now, by signal 0 (ESRCH and EPERM: not): what `--server` checks
   * ASHA_EXIT_WITH_PID against (docs/plans/archive/idle-shutdown.md R6). `processRunning` (src/daemon/lifetime.ts) in production.
   */
  readonly processRunning: (pid: number) => boolean;
  /**
   * A live process's command line, `ps -o command= -p <pid>` bounded at 2,000 ms, or null when no such process exists
   * (ps exits 1 printing nothing); any other failure throws. What tells a stopping asha daemon from a reused pid
   * (docs/plans/archive/debt-paydown.md R15).
   */
  readonly processCommand: (pid: number) => Promise<string | null>;
  /**
   * The time in ms (`Date.now` in production): what each bound the CLI polls to is read against — a started daemon
   * answering (serverStartMs), and a daemon exiting (serverStopMs). `sleep` is the wait between two polls.
   */
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly timing: CliTiming;
  /**
   * Whether stdout and stderr are terminals. Text printed to a terminal has its control characters replaced
   * (scrubControl), so a message cannot move the cursor, retitle the window or write the clipboard.
   */
  readonly terminal: { readonly stdout: boolean; readonly stderr: boolean };
  /** What the user types or pipes, for --interactive: one string per line, and whether it comes from a terminal. */
  readonly input: CliInput;
  /** Resolves on the first Ctrl-C after it is called (process SIGINT); --interactive ends with exit 130 then. */
  readonly interrupt: () => Promise<void>;
  /** The login name (`os.userInfo().username`), read only when a message carries no user= (cli-interactive R16). */
  readonly loginName: () => string;
  /** The folder `asha` runs in: relative paths a message attaches, and where returned files are saved (agent-files R1, R12a). */
  readonly cwd: () => string;
  /** The user's home folder: what a leading `~/` names (agent-files R1). */
  readonly homeDir: () => string;
  /**
   * Whether `path` names an existing file or folder, by lstat (`pathExists` in interactive.ts in production): a
   * session's line whose first word is a `/word` that does is a message, not a command (cli-interactive R5).
   */
  readonly pathExists: (path: string) => Promise<boolean>;
  /** How `--portal` opens the page (docs/plans/archive/portal.md R1). */
  readonly portal: PortalOpener;
  /** launchd, sudo and the user, for the optional service (docs/plans/archive/persistent-macos.md R7). */
  readonly service: ServiceHost;
}

/** `--portal`'s two effects on the machine, injected so each is testable. */
interface PortalOpener {
  /** Writes the forwarding file as a new 0600 file renamed into place, replacing any earlier one (writePrivateFile). */
  writeFile(path: string, content: string): Promise<void>;
  /**
   * Spawns `open <path>` (found by PATH): its exit — a code, or the signal that ended it — and a kill. `exited`
   * rejects when it cannot be spawned.
   */
  open(path: string): { readonly exited: Promise<number | NodeJS.Signals>; kill(): void };
}

/** How long `--portal` waits for `open` to exit before it kills it (R1). */
export const PORTAL_OPEN_MS = 10_000;

interface CliTiming {
  /** Bound on a daemon the CLI started becoming healthy. */
  readonly serverStartMs: number;
  /** Bound on the daemon exiting after `--stop`. */
  readonly serverStopMs: number;
  /** Bound on silence on the conversation stream; heartbeats arrive well inside it. */
  readonly streamIdleMs: number;
  readonly pollMs: number;
  /** Bound on an upload's answer (agent-files R3a): 260 s, 20 s past the daemon's 240. */
  readonly uploadAnswerMs: number;
  /** Bound on silence in a returned file's body (agent-files R12a): 30 s. */
  readonly downloadIdleMs: number;
}

export const USAGE = `asha — Autonomous Simple Harness for Agents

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
                   when not at a terminal); all and channel= take teams'
                   notes too (channel=: that channel's users' notes)
  asha --reset-state notes=<team> [--yes]
                   remove every note one team keeps, listed first and
                   confirmed as all is
  asha --reset-state channel=<channel> [name=<name> [team=<team>]] user=<id> [--yes]
                   erase one user's saved memory, and their files in a saved
                   workspace whose image can erase them, from the agents
                   named, and their lines from the channel's transcript;
                   without name=, their notes in every team too; files and
                   boards are shared by every user and are kept
  asha --notes team=<team> [kind=<kind>] [channel=<channel> user=<id>]
                   print a team's notes, newest first: what it learned on
                   this server and what each user prefers; kind= one kind,
                   channel= and user= one user's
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
  asha --set-tenant name=<name> path=<absolute executable path> claimGiB=<n>
                   tell asha of a server on this machine that is not asha's:
                   while a process of that executable runs, asha counts it at
                   claimGiB GiB at least (1 to 1024; at most 16 tenants)
  asha --unset-tenant name=<name>
                   forget a tenant declared with --set-tenant
  asha --cancel-job id=<id>
                   stop a job an agent started, on any channel; a job that has
                   ended is shown as it is, nothing changed
  asha --resources show the memory free and what holds it, the GPU's holder
                   and every job not discarded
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
  asha --cloud apps on|off
                   let applications you open in the website start their own
                   teams on this server (on), or stop that (off)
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
`;

/**
 * The context the commands run with: CliContext plus where progress goes —
 * stderr with --verbose, nowhere without it. Errors and warnings always go to
 * stderr: a failure must still say why, or it would read as an empty answer.
 */
export type Ctx = CliContext & {
  readonly progress: (text: string) => void;
  /** The daemon builds already warned about in this command or session (warnStale): each is warned about once. */
  readonly warnedBuilds: Set<string>;
  /**
   * The stale daemon files already reported in this command or interactive session, by port: a start polls findDaemon
   * until the new daemon rewrites the file, and the note for a dead daemon's file — its port did not answer, or answered
   * 401 with the file's pid dead — is said once, not on every poll (found by p20-b, 2026-09-29; the 401 note since the
   * cleanup review's R2-SEM-056, 2026-10-23).
   */
  readonly notedStalePorts: Set<number>;
  /** Aborted when the user interrupts --interactive: every wait for the daemon gives up at once. */
  readonly signal: AbortSignal;
  /**
   * `--accept-all-licenses` was given: a launch refused for licences not agreed agrees without asking
   * (docs/plans/archive/licence-agreement.md R6). Read on such a refusal alone, so it changes nothing on any other command.
   */
  readonly acceptAllLicenses: boolean;
};

/** The flag that agrees to a launch's licences without asking (licence-agreement R6), taken off as --verbose is. */
const ACCEPT_ALL_LICENSES = '--accept-all-licenses';

/** `start`\u2013`end` inclusive, as the literal characters: builds CONTROL_PATTERN without a control character written
 * directly into a regex literal (no-control-regex). */
function charRange(start: number, end: number): string {
  let range = '';
  for (let code = start; code <= end; code += 1) range += String.fromCharCode(code);
  return range;
}

/** Every C0 and C1 control character and DEL, except line feed (0x0a) and tab (0x09). */
const CONTROL_PATTERN = new RegExp(`[${charRange(0x00, 0x08)}${charRange(0x0b, 0x1f)}${charRange(0x7f, 0x9f)}]`, 'g');

/**
 * Replaces every C0 and C1 control character and DEL, except line feed and tab, with U+FFFD: text a model or
 * another user wrote cannot move a terminal's cursor, retitle its window or set its clipboard (OSC 52).
 */
export function scrubControl(text: string): string {
  return text.replace(CONTROL_PATTERN, '\ufffd');
}

/** The flags that name a mode; --interactive combines with none of them (R1). */
const MODES = [
  '--launch',
  '--watch',
  '--portal',
  '--app',
  '--server',
  '--start',
  '--status',
  '--stop',
  '--install-service',
  '--uninstall-service',
  '--restart',
  '--help',
  '--list-state',
  '--reset-state',
  '--notes',
  '--transcript',
  '--install-module',
  '--uninstall-module',
  '--set-secret',
  '--enable-module',
  '--approve',
  '--create-vm',
  '--resize-vm',
  '--set-tenant',
  '--unset-tenant',
  '--cancel-job',
  '--resources',
  '--set-folder',
  '--unset-folder',
  '--set-data-folder',
  '--unset-data-folder',
  '--run-workflow',
  '--login',
  '--logout',
  '--cloud',
  '--connector',
] as const;

/**
 * The running context: `stdout` and `stderr` scrub control characters when the terminal shows them raw (R14);
 * `--verbose` turns progress on. Its own function, never inlined into runCli: a nested closure defined directly in
 * a function's body inflates that function's own cognitive complexity far past what its statements alone would
 * (measured here, 2026-10-13 — three closures, otherwise-simple guard clauses after them costing +4 each instead
 * of +1), so runCli's dispatch stays readable only with this built apart from it.
 */
function makeCliContext(cliContext: CliContext, verbose: boolean, acceptAllLicenses: boolean): Ctx {
  const stdout = cliContext.terminal.stdout
    ? (text: string) => {
        cliContext.stdout(scrubControl(text));
      }
    : cliContext.stdout;
  const stderr = cliContext.terminal.stderr
    ? (text: string) => {
        cliContext.stderr(scrubControl(text));
      }
    : cliContext.stderr;
  return {
    ...cliContext,
    stdout,
    stderr,
    progress: verbose ? stderr : () => undefined,
    warnedBuilds: new Set(),
    notedStalePorts: new Set(),
    signal: new AbortController().signal,
    acceptAllLicenses,
  };
}

export async function runCli(rawArgv: readonly string[], cliContext: CliContext): Promise<number> {
  const argv = rawArgv.filter((a) => a !== '--verbose' && a !== ACCEPT_ALL_LICENSES);
  const ctx = makeCliContext(cliContext, rawArgv.includes('--verbose'), rawArgv.includes(ACCEPT_ALL_LICENSES));
  if (argv.includes('--quiet')) {
    // Refused rather than ignored: a script's --quiet would otherwise keep working while its meaning changed.
    ctx.stderr(`--quiet is gone: asha is quiet by default; add --verbose for progress\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (argv.includes('--interactive')) return runInteractive(ctx, argv);
  if (argv[0] === '--launch') return runLaunch(ctx, argv.slice(1));
  if (argv[0] === '--run-workflow') return runWorkflowCommand(ctx, argv.slice(1));
  // Extension modules (docs/plans/archive/extension-modules.md R4, R24, R28), and --reset-state: one flag, args untouched.
  const simple = SIMPLE_COMMANDS[argv[0] ?? ''];
  if (simple !== undefined) return simple(ctx, argv.slice(1));
  if (argv[0] === '--portal') return runPortal(ctx, argv.slice(1));
  if (argv[0] === '--app') return runApp(ctx, argv.slice(1));
  // docs/plans/archive/portal-demo-stop.md R4: one channel's agents, the daemon left running; --stop alone is unchanged.
  if (argv[0] === '--stop' && argv.length > 1) return runStopChannel(ctx, argv.slice(1));
  if (argv[0] === '--watch') return runWatch(ctx, argv.slice(1));
  if (argv[0] === '--start') return runStart(ctx, argv.slice(1));
  if (argv.length === 1) {
    switch (argv[0]) {
      case '--server':
        return server(ctx);
      case '--status':
        return status(ctx);
      case '--stop':
        return stop(ctx);
      case '--list-state':
        return listState(ctx);

      case '--help':
        ctx.stdout(USAGE);
        return EXIT.ok;
    }
  }
  return runMessage(ctx, argv);
}

/** --reset-state and every extension-module command: one flag, its own args untouched (R4, R24, R28). */
const SIMPLE_COMMANDS: Readonly<Record<string, (ctx: Ctx, args: readonly string[]) => Promise<number>>> = {
  '--reset-state': resetState,
  '--notes': notesCommand,
  '--transcript': transcriptCommand,
  '--install-module': installCommand,
  '--uninstall-module': uninstallCommand,
  '--set-secret': setSecretCommand,
  '--enable-module': enableCommand,
  '--approve': approveCommand,
  '--create-vm': createVmCommand,
  // A daemon of this home, running or stopping, refuses the resize (asha-vm R19).
  '--resize-vm': (ctx, args) =>
    resizeVmCommand(
      ctx,
      args,
      async () => (await findDaemon(ctx, { warnStale: false, stopping: true })).kind !== 'absent',
    ),
  '--set-tenant': setTenantCommand,
  '--unset-tenant': unsetTenantCommand,
  '--cancel-job': cancelJobCommand,
  '--resources': resourcesCommand,
  '--set-folder': setFolderCommand,
  '--unset-folder': unsetFolderCommand,
  '--set-data-folder': setDataFolderCommand,
  '--unset-data-folder': unsetDataFolderCommand,
  '--login': loginCommand,
  '--logout': logoutCommand,
  '--cloud': cloudCommand,
  '--connector': connectorCommand,
  '--install-service': installServiceCommand,
  '--uninstall-service': uninstallServiceCommand,
  '--restart': restartCommand,
};

/** runCli's --interactive: a session's user=, else the login name's default (cli-interactive R16). */
async function runInteractive(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const rest = argv.filter((a) => a !== '--interactive');
  const session = parseInteractiveArgs(rest);
  if (typeof session === 'string') {
    ctx.stderr(`${session}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (session.user !== undefined) return interactive(ctx, { ...session, user: session.user });
  const user = defaultUser(ctx);
  return user === undefined ? EXIT.failed : interactive(ctx, { ...session, user });
}

/** runCli's --launch: recipe=<recipe> or team=<team>, exactly one, and optionally channel=<name>. */
async function runLaunch(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, ['recipe', 'team', 'channel', 'rung'], ['rung']);
  const values = typeof parsed === 'string' ? undefined : parsed.values;
  const recipe = values?.get('recipe');
  const team = values?.get('team');
  if (values === undefined || typeof parsed === 'string' || (recipe === undefined) === (team === undefined)) {
    ctx.stderr(`--launch takes recipe=<recipe> or team=<team>, and optionally channel=<name>

${USAGE}`);
    return EXIT.usage;
  }
  const rungs = rungsFrom(parsed.repeated.get('rung'));
  if (!rungs.ok) {
    ctx.stderr(`${rungs.problem}\n\n${USAGE}`);
    return EXIT.usage;
  }
  const grant = recipe !== undefined ? { recipe } : { team: present(team, 'team, since recipe= was not given') };
  return launch(ctx, grant, values.get('channel') ?? DEFAULT_CHANNEL, rungs.rungs);
}

/** runCli's --run-workflow: name=<name>, and optionally user=<id> (docs/plans/archive/workflows.md R3). */
async function runWorkflowCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const parsed = parseArgs(argv, ['name', 'user', 'rung'], ['rung']);
  const values = typeof parsed === 'string' ? undefined : parsed.values;
  const name = values?.get('name');
  if (typeof parsed === 'string' || values === undefined || name === undefined) {
    ctx.stderr(`--run-workflow takes name=<name>, and optionally user=<id>\n\n${USAGE}`);
    return EXIT.usage;
  }
  const rungs = rungsFrom(parsed.repeated.get('rung'));
  if (!rungs.ok) {
    ctx.stderr(`${rungs.problem}\n\n${USAGE}`);
    return EXIT.usage;
  }
  const given = values.get('user');
  if (given !== undefined) {
    // Checked before the run: the daemon would refuse it only at the message, after the team had launched (the
    // workflows plan's completion review, its finding 4).
    const problem = userIdProblem(given, { isDefault: false });
    if (problem !== undefined) {
      ctx.stderr(`✗ ${problem}\n`);
      return EXIT.usage;
    }
  }
  const user = given ?? defaultUser(ctx);
  return user === undefined ? EXIT.failed : runWorkflow(ctx, name, user, rungs.rungs);
}

/**
 * The daemon's workflows listing (R3), bounded by the stream idle bound, headers and body; or the exit code once its
 * refusal, or its silence past the bound, is printed. An interrupt before the run began is the interrupt's code.
 */
async function workflowListing(ctx: Ctx, daemon: FoundDaemon): Promise<WorkflowsResponse | number> {
  const signal = withTimeout(ctx.timing.streamIdleMs, ctx.signal);
  try {
    // `all=1`: a run must find the gate's own workflow too, which a plain listing leaves out (R2).
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.workflows}?all=1`, {
      headers: { authorization: `Bearer ${daemon.credential}` },
      signal,
    });
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine('refused the workflows listing', response.status, await response.text()));
      return EXIT.failed;
    }
    return (await response.json()) as WorkflowsResponse;
  } catch (error) {
    if (ctx.signal.aborted) return EXIT.interrupted;
    // Not interrupted, so its bound passed.
    if (signal.aborted) {
      ctx.stderr(`✗ the workflows listing: no answer in ${String(ctx.timing.streamIdleMs)} ms\n`);
      return EXIT.failed;
    }
    throw error;
  }
}

/**
 * One workflow's run (docs/plans/archive/workflows.md R3): the daemon's listing read; the team launched on a channel of the
 * run's own, `<name>-<8 hex>`, as `--launch` does; the prompt sent to its member as `user`, as a message is, the reply
 * printed and its files saved; then the channel stopped as `--stop channel=` stops it — unless the workflow says
 * "stay", or the team asked the user a question, when the team is left online, said. A failed launch stops what it
 * left (a rollback can leave members online), and so does an interrupt (SIGINT, SIGTERM, SIGHUP): the run exits 130.
 * Its code: the launch's when it fails; else the message's when non-zero; else the stop's.
 */
async function runWorkflow(outer: Ctx, name: string, user: string, rungs: LaunchRungs): Promise<number> {
  const daemon = await runningDaemon(outer);
  if (daemon === undefined) return EXIT.failed;
  const listing = await workflowListing(outer, daemon);
  if (typeof listing === 'number') return listing;
  const entry = listing.workflows.find((w) => w.name === name);
  if (entry === undefined) {
    const known = listing.workflows.map((w) => w.name).join(', ');
    outer.stderr(`✗ no workflow named ${name}: the daemon lists ${known === '' ? 'none' : known}\n`);
    return EXIT.failed;
  }
  if (!isWorkflow(entry)) {
    outer.stderr(`✗ workflow ${name} cannot run: ${entry.problem}\n`);
    return EXIT.failed;
  }
  const channel = workflowChannel(name, randomBytes(4));
  outer.stdout(`workflow ${name}: team ${entry.team} on channel ${channel}\n`);
  // Its team's host pack still installing: the run goes on, its launch waiting for the install (host-pack-auto-install
  // R6, R3), so the wait is said, always — its progress is the launch's, with --verbose, as --launch prints it.
  if (entry.installing !== undefined)
    outer.stderr(`› ${workflowInstallingLine(name, entry.installing)} (--verbose shows its progress)\n`);
  const interrupt = new AbortController();
  const unsubscribe = outer.shutdownSignals(() => {
    interrupt.abort();
  });
  const ctx: Ctx = { ...outer, signal: AbortSignal.any([outer.signal, interrupt.signal]) };
  try {
    const launched = await launch(ctx, { team: entry.team }, channel, rungs);
    // Set from the stream's callback, so held in an object: a let would read as never assigned here.
    const seen = { asked: false };
    const sent =
      launched === EXIT.ok && !interrupt.signal.aborted
        ? await converse(
            ctx,
            { channel, to: entry.to, user, message: entry.prompt },
            {
              printer: new DeltaPrinter(ctx.progress),
              deltas: true,
              onEvent: (event) => {
                if (event.type === 'message' && event.message.asks === true) seen.asked = true;
              },
            },
          )
        : undefined;
    if (interrupt.signal.aborted) {
      outer.stderr(`✗ workflow ${name} interrupted: stopping its team on channel ${channel}\n`);
      await stopChannel(outer, channel, { quietWhenEmpty: true });
      return EXIT.interrupted;
    }
    if (sent === undefined) {
      await stopChannel(outer, channel, { quietWhenEmpty: true });
      return launched;
    }
    if (entry.end === 'stay' || seen.asked) {
      outer.stdout(workflowStaysLine(channel, seen.asked));
      return sent;
    }
    const stopped = await stopChannel(outer, channel);
    return sent === EXIT.ok ? stopped : sent;
  } finally {
    unsubscribe();
  }
}

/** runCli's --portal: user=<id>, else the login name's default. */
async function runPortal(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const values = parseKeyValues(argv, ['user']);
  if (typeof values === 'string') {
    ctx.stderr(`--portal takes only user=<id>\n\n${USAGE}`);
    return EXIT.usage;
  }
  const given = values.get('user');
  if (given !== undefined) {
    // Checked here: the page drops a user ID that is not one, and would open with the field empty.
    const problem = userIdProblem(given, { isDefault: false });
    if (problem !== undefined) {
      ctx.stderr(`✗ ${problem}\n`);
      return EXIT.usage;
    }
    return portal(ctx, given);
  }
  const user = defaultUser(ctx);
  return user === undefined ? EXIT.failed : portal(ctx, user);
}

/**
 * runCli's --app <slug> [user=<id>] (docs/plans/archive/applications.md R57): the slug and user= checked, as --portal's.
 * The login name's default user is not settled here: whether the application takes one is known only once the daemon
 * has listed it ({@link openApp}).
 */
async function runApp(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const [slug, ...rest] = argv;
  const values = parseKeyValues(rest, ['user']);
  if (slug === undefined || !APP_SLUG_PATTERN.test(slug) || typeof values === 'string') {
    ctx.stderr(`--app takes an application's name (${String(APP_SLUG_PATTERN)}), then only user=<id>\n\n${USAGE}`);
    return EXIT.usage;
  }
  const given = values.get('user');
  if (given !== undefined) {
    const problem = userIdProblem(given, { isDefault: false });
    if (problem !== undefined) {
      ctx.stderr(`✗ ${problem}\n`);
      return EXIT.usage;
    }
    return openApp(ctx, slug, given);
  }
  return openApp(ctx, slug, undefined);
}

/** runCli's --stop channel=<name> (portal-demo-stop R4): one channel's agents, the daemon left running. */
async function runStopChannel(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const values = parseKeyValues(argv, ['channel']);
  const channel = typeof values === 'string' ? undefined : values.get('channel');
  if (typeof values === 'string' || channel === undefined || !NAME_PATTERN.test(channel)) {
    ctx.stderr(`--stop takes nothing, or channel=<name> (${String(NAME_PATTERN)})\n\n${USAGE}`);
    return EXIT.usage;
  }
  return stopChannel(ctx, channel);
}

/** runCli's --watch channel=<name>. */
async function runWatch(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const channel = parseWatchArgs(argv);
  if (channel === undefined) {
    ctx.stderr(`--watch takes only channel=<name>\n\n${USAGE}`);
    return EXIT.usage;
  }
  return watch(ctx, channel);
}

/** runCli's fallback: message=…, attaching file= strictly (agent-files R1, R2), the default user applied here
 * alone since parseMessageArgs stays pure (cli-interactive R16). */
async function runMessage(ctx: Ctx, argv: readonly string[]): Promise<number> {
  // `--accept-all-licenses` with nothing else on the line (`--verbose` aside) is a command of its own: it agrees to every
  // licence and notice outstanding, never the usage (the owner's report of 2026-12-19, policy R282).
  if (argv.length === 0 && ctx.acceptAllLicenses) return acceptAllLicencesCommand(ctx);
  const parsed = parseMessageArgs(argv);
  if (typeof parsed === 'string') {
    ctx.stderr(`${parsed}\n\n${USAGE}`);
    return EXIT.usage;
  }
  const { request, files } = parsed;
  // file= attaches each named file, strictly: one that cannot attach refuses the message (agent-files R1, R2).
  const attach: AttachRequest | undefined = files.length === 0 ? undefined : { kind: 'files', paths: files };
  const options = {
    printer: new DeltaPrinter(ctx.progress),
    deltas: true,
    ...(attach === undefined ? {} : { attach }),
  };
  if (request.user !== undefined) return converse(ctx, request, options);
  const user = defaultUser(ctx);
  return user === undefined ? EXIT.failed : converse(ctx, { ...request, user }, options);
}

/**
 * Whether the response is not the daemon's event stream (R7, amendment 6): a daemon of an older build answers
 * NDJSON, which this CLI cannot read. Says so, naming the type it got, rather than waiting on it for nothing.
 */
export function notEventStream(ctx: Pick<Ctx, 'stderr'>, response: Response, what: string): boolean {
  const type = response.headers.get('content-type') ?? '(none)';
  if (type === SSE_CONTENT_TYPE || type.startsWith(`${SSE_CONTENT_TYPE};`)) return false;
  ctx.stderr(
    `✗ the daemon answered the ${what} with ${type}, not ${SSE_CONTENT_TYPE}: it runs a different build than this asha. Run asha --stop to use this build.\n`,
  );
  return true;
}

/**
 * The user ID a message without user= carries (cli-interactive R16): the login name, converted to fit the user-ID
 * rule and checked against it before any daemon is found or started. A changed name is announced, always; a name
 * that still breaks the rule, or cannot be read, is refused loudly — never replaced by an issued ID (PRINCIPLES §9).
 * Undefined once the refusal has been printed.
 */
function defaultUser(ctx: Ctx): string | undefined {
  const resolved = defaultUserOf(ctx.loginName);
  if ('refusal' in resolved) {
    ctx.stderr(`✗ ${resolved.refusal}\n`);
    return undefined;
  }
  // Not progress: the owner's answer promises this line with no condition (record login-name-refused).
  if (resolved.note !== undefined) ctx.stderr(`› ${resolved.note}\n`);
  return resolved.user;
}

/**
 * `message=…` with optional `recipe=`, `channel=`, `to=`, `posts=` and `tokens=` (the conversation's budget,
 * docs/plans/archive/patterns-phase-3.md R15), each at most once, and `file=` any number of times (the one key that repeats,
 * agent-files R1). Returns an error string when malformed.
 */
/** parseMessageArgs' conversation= branch: channel=, user= and message= only (patterns-phase-3 R27). */
/** parseMessageArgs' result: a request and the files it attaches, or the error naming what is wrong. */
type MessageArgsResult = { readonly request: ConversationRequest; readonly files: readonly string[] } | string;

/**
 * `message`, as parseMessageArgs' result: every one of its return statements goes through a function typed to
 * this same result (this one, or one of the builders below), never a literal — a function whose return
 * statements directly construct conflicting shapes (a string here, an object literal there) is reported as not
 * always returning the same type (sonarjs/function-return-type), even where the shapes could never both occur.
 */
function messageArgsProblem(message: string): MessageArgsResult {
  return message;
}

function answerRequestFrom(values: ReadonlyMap<string, string>, answers: string, message: string): MessageArgsResult {
  const user = values.get('user');
  return {
    request: {
      ...(user === undefined ? {} : { user }),
      channel: values.get('channel') ?? DEFAULT_CHANNEL,
      conversation: answers,
      message,
    },
    files: [],
  };
}

/** parseMessageArgs' new-message branch (not answering a conversation): recipe=, to=, topic= and the budget. */
function newMessageRequest(
  values: ReadonlyMap<string, string>,
  repeated: ReadonlyMap<string, readonly string[]>,
  message: string,
  recipe: string | undefined,
  to: string | undefined,
  topic: string | undefined,
  budget: ConversationBudgetRequest | undefined,
  rungs: LaunchRungs,
): MessageArgsResult {
  const user = values.get('user');
  return {
    request: {
      ...(user === undefined ? {} : { user }),
      channel: values.get('channel') ?? DEFAULT_CHANNEL,
      ...(recipe === undefined ? {} : { recipe }),
      ...(to === undefined ? {} : { to }),
      ...(topic === undefined ? {} : { topic }),
      message,
      ...(budget === undefined ? {} : { budget }),
      ...rungsBody(rungs),
    },
    files: repeated.get('file') ?? [],
  };
}

export function parseMessageArgs(argv: readonly string[]): MessageArgsResult {
  if (argv.length === 0) return messageArgsProblem('nothing to do');
  const parsed = parseArgs(
    argv,
    ['user', 'recipe', 'channel', 'to', 'topic', 'message', 'file', 'posts', 'tokens', 'conversation', 'rung'],
    ['file', 'rung'],
  );
  if (typeof parsed === 'string') return messageArgsProblem(parsed);
  const { values, repeated } = parsed;
  const message = values.get('message');
  if (message === undefined) return messageArgsProblem('missing message=');
  // An answer to the ask a conversation waits on (docs/plans/archive/patterns-phase-3.md R27): channel=, user= and message= only.
  const answers = values.get('conversation');
  if (answers !== undefined) {
    const beside = ['recipe', 'to', 'topic', 'file', 'posts', 'tokens', 'rung'].filter(
      (k) => values.has(k) || repeated.has(k),
    );
    if (beside.length > 0) {
      const names = beside.map((k) => `${k}=`).join(', ');
      return messageArgsProblem(
        `conversation= answers what an agent asked: it takes only channel=, user= and message=, not ${names}`,
      );
    }
    return answerRequestFrom(values, answers, message);
  }
  const recipe = values.get('recipe');
  const to = values.get('to');
  // A topic (docs/plans/archive/patterns-phase-3.md R21) reaches the agents subscribed to it: never with to=, one agent.
  const topic = values.get('topic');
  if (topic !== undefined && to !== undefined)
    return messageArgsProblem('topic= and to= cannot be given together: a message goes to a topic or to one agent');
  if (topic !== undefined && !NAME_PATTERN.test(topic))
    return messageArgsProblem(`topic= must be a topic name (${String(NAME_PATTERN)}), not ${topic}`);
  const budget = budgetOfText({
    ...(values.has('posts') ? { posts: present(values.get('posts'), 'posts=, since it is present') } : {}),
    ...(values.has('tokens') ? { tokens: present(values.get('tokens'), 'tokens=, since it is present') } : {}),
  });
  if (typeof budget === 'string') return messageArgsProblem(budget);
  const rungs = recipeRungs(repeated.get('rung'), recipe);
  if (!rungs.ok) return messageArgsProblem(rungs.problem);
  return newMessageRequest(values, repeated, message, recipe, to, topic, budget, rungs.rungs);
}

/** parseConversationArgs' error, typed as its result (see messageArgsProblem on why every return must go through one). */
function conversationArgsProblem(message: string): ConversationRequest | string {
  return message;
}

/** parseConversationArgs' success, typed the same way as conversationArgsProblem. */
function conversationArgsOk(request: ConversationRequest): ConversationRequest | string {
  return request;
}

/** A message command's request, for one that attaches no file (`file=` is refused here: parseMessageArgs reads it). */
export function parseConversationArgs(argv: readonly string[]): ConversationRequest | string {
  const parsed = parseMessageArgs(argv);
  if (typeof parsed === 'string') return conversationArgsProblem(parsed);
  if (parsed.files.length > 0)
    return conversationArgsProblem('file= attaches a file to a message: parseMessageArgs reads it');
  return conversationArgsOk(parsed.request);
}

/** parseInteractiveArgs' error, typed as its result (see messageArgsProblem on why every return must go through one). */
function interactiveArgsProblem(message: string): InteractiveSession | string {
  return message;
}

/** parseInteractiveArgs' session, once its arguments are known well-formed; typed the same way as the error. */
function interactiveSessionFrom(values: ReadonlyMap<string, string>, rungs: LaunchRungs): InteractiveSession | string {
  const user = values.get('user');
  const recipe = values.get('recipe');
  const to = values.get('to');
  return {
    ...(user === undefined ? {} : { user }),
    channel: values.get('channel') ?? DEFAULT_CHANNEL,
    ...(recipe === undefined ? {} : { recipe }),
    ...(to === undefined ? {} : { to }),
    ...rungsBody(rungs),
  };
}

/**
 * The session `--interactive` starts: `user=`, `recipe=`, `channel=` and `to=`, each at most once. Returns an error
 * string for another mode or `message=` beside it, or malformed arguments.
 */
export function parseInteractiveArgs(argv: readonly string[]): InteractiveSession | string {
  const mode = argv.find((a) => (MODES as readonly string[]).includes(a));
  if (mode !== undefined) return interactiveArgsProblem(`--interactive cannot be combined with ${mode}`);
  if (argv.some((a) => a.startsWith('message=')))
    return interactiveArgsProblem('--interactive takes no message=: type each message after it starts');
  // agent-files R1: in a session a path in a line attaches its file; file= is a single message's.
  if (argv.some((a) => a.startsWith('file=')))
    return interactiveArgsProblem(
      '✗ file= is for a single message: in --interactive, a path in a line attaches its file',
    );
  // patterns-phase-3 R15: a budget is one message's, given on its command.
  const budgetKey = argv.find((a) => a.startsWith('posts=') || a.startsWith('tokens='));
  if (budgetKey !== undefined) {
    const budgetName = present(budgetKey.split('=')[0], "the budget key's name");
    return interactiveArgsProblem(
      `--interactive takes no ${budgetName}=: a budget is one message's (asha ${budgetName}=<n> message=…)`,
    );
  }
  const parsed = parseArgs(argv, ['user', 'recipe', 'channel', 'to', 'rung'], ['rung']);
  if (typeof parsed === 'string') return interactiveArgsProblem(parsed);
  const rungs = recipeRungs(parsed.repeated.get('rung'), parsed.values.get('recipe'));
  if (!rungs.ok) return interactiveArgsProblem(rungs.problem);
  return interactiveSessionFrom(parsed.values, rungs.rungs);
}

/**
 * `rung=<ladder>:<model>` values as a launch's rungs (docs/plans/archive/model-ladder.md R9): each ladder at most once, or the
 * usage error naming what is wrong.
 */
function rungsFrom(
  values: readonly string[] | undefined,
): { readonly ok: true; readonly rungs: LaunchRungs } | { readonly ok: false; readonly problem: string } {
  const rungs: Record<string, string> = {};
  for (const value of values ?? []) {
    const at = value.indexOf(':');
    const ladder = value.slice(0, at);
    if (at <= 0 || at === value.length - 1) return { ok: false, problem: `rung= takes <ladder>:<model>, not ${value}` };
    if (ladder in rungs) return { ok: false, problem: `rung= names model ladder ${ladder} twice` };
    rungs[ladder] = value.slice(at + 1);
  }
  const problem = Object.keys(rungs).length === 0 ? undefined : rungsProblem(rungs);
  return problem === undefined ? { ok: true, rungs } : { ok: false, problem: `rung=: ${problem}` };
}

/** A message's or a session's rungs: `rungsFrom`'s, given only with the `recipe=` whose launch they choose for. */
function recipeRungs(
  values: readonly string[] | undefined,
  recipe: string | undefined,
): { readonly ok: true; readonly rungs: LaunchRungs } | { readonly ok: false; readonly problem: string } {
  const rungs = rungsFrom(values);
  if (rungs.ok && recipe === undefined && Object.keys(rungs.rungs).length > 0)
    return { ok: false, problem: 'rung= is given only with recipe=, whose launch it chooses for' };
  return rungs;
}

/** A request's `rungs` key: present only when a rung is named, so a body naming none is as it always was. */
function rungsBody(rungs: LaunchRungs): { readonly rungs?: LaunchRungs } {
  return Object.keys(rungs).length === 0 ? {} : { rungs };
}

/** The channel for `--watch [channel=…]`, or undefined when the arguments are malformed. */
function parseWatchArgs(argv: readonly string[]): string | undefined {
  const values = parseKeyValues(argv, ['channel']);
  if (typeof values === 'string') return undefined;
  return values.get('channel') ?? DEFAULT_CHANNEL;
}

function parseKeyValues(argv: readonly string[], keys: readonly string[]): Map<string, string> | string {
  const parsed = parseArgs(argv, keys, []);
  return typeof parsed === 'string' ? parsed : parsed.values;
}

/** parseArgs' result: the once-only and the repeatable keys' values, or the error naming what is wrong. */
type ParsedArgs = { readonly values: Map<string, string>; readonly repeated: Map<string, string[]> } | string;

/** parseArgs' error, typed as its result (see messageArgsProblem on why every return must go through one). */
function parseArgsProblem(message: string): ParsedArgs {
  return message;
}

/** parseArgs' success, typed the same way as parseArgsProblem. */
function parsedArgsOk(values: Map<string, string>, repeated: Map<string, string[]>): ParsedArgs {
  return { values, repeated };
}

/** `key=value` arguments: each key of `keys` at most once, but those of `repeatable` any number of times (in order). */
function parseArgs(argv: readonly string[], keys: readonly string[], repeatable: readonly string[]): ParsedArgs {
  const values = new Map<string, string>();
  const repeated = new Map<string, string[]>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : '';
    if (!keys.includes(key)) return parseArgsProblem(`unrecognized argument: ${arg}`);
    const value = arg.slice(eq + 1);
    if (value === '') return parseArgsProblem(`${key}= is empty`);
    if (repeatable.includes(key)) {
      repeated.set(key, [...(repeated.get(key) ?? []), value]);
      continue;
    }
    if (values.has(key)) return parseArgsProblem(`${key}= given twice`);
    values.set(key, value);
  }
  return parsedArgsOk(values, repeated);
}

/** The environment variables that set a daemon's lifetime (docs/plans/archive/idle-shutdown.md R1, R4, R6). */
const LifetimeEnv = {
  modelIdleMs: 'ASHA_MODEL_IDLE_MS',
  exitWithPid: 'ASHA_EXIT_WITH_PID',
} as const;

/**
 * The daemon's idle stop's variable, removed with the stop (idle-shutdown R3, R4 as amended 2026-12-05: the owner, "The
 * server should never stop itself because it is idle"): set at all, it fails the start, never silently ignored.
 */
const REMOVED_IDLE_EXIT_ENV = 'ASHA_IDLE_EXIT_MS';

/** A positive whole number, no sign, no leading zero, within Number's exact integers: a duration or a pid. */
const POSITIVE_WHOLE = /^[1-9]\d{0,14}$/;

/** A lifetime variable the daemon's environment gets wrong (R4, R6): the message names the variable and its value. */
export class LifetimeEnvInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LifetimeEnvInvalid';
  }
}

/** `env[name]` as a positive whole number, or undefined when it is not set; anything else throws LifetimeEnvInvalid. */
function wholeFrom(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const value = env[name];
  if (value === undefined) return undefined;
  if (!POSITIVE_WHOLE.test(value))
    throw new LifetimeEnvInvalid(`${name}=${JSON.stringify(value)} is not a positive whole number`);
  return Number(value);
}

/**
 * The daemon's lifetime from its environment: ASHA_MODEL_IDLE_MS (absent: MODEL_IDLE_UNLOAD_MS), a positive whole
 * number of milliseconds; ASHA_EXIT_WITH_PID, a positive whole number naming a process of this user running now (R6).
 * ASHA_IDLE_EXIT_MS, removed, is refused whatever its value: the daemon never stops for idleness (R4 as amended
 * 2026-12-05). Throws LifetimeEnvInvalid for any of them it cannot use.
 */
export function lifetimeFrom(env: NodeJS.ProcessEnv, running: (pid: number) => boolean): LifetimeOptions {
  if (env[REMOVED_IDLE_EXIT_ENV] !== undefined)
    throw new LifetimeEnvInvalid(
      `${REMOVED_IDLE_EXIT_ENV} is removed: the daemon never stops itself for idleness; unset it (it is set to ${JSON.stringify(env[REMOVED_IDLE_EXIT_ENV])})`,
    );
  const modelIdleMs = wholeFrom(env, LifetimeEnv.modelIdleMs);
  const exitWithPid = wholeFrom(env, LifetimeEnv.exitWithPid);
  if (exitWithPid !== undefined && !running(exitWithPid))
    throw new LifetimeEnvInvalid(
      `${LifetimeEnv.exitWithPid}=${String(exitWithPid)} names no running process of this user`,
    );
  return {
    modelIdleMs: modelIdleMs ?? MODEL_IDLE_UNLOAD_MS,
    ...(exitWithPid === undefined ? {} : { exitWithPid }),
  };
}

/**
 * The exit code of a server that `asha --restart` stopped (docs/plans/archive/persistent-macos.md R13, R19): launchd starts a
 * job again after any code but 0. sysexits.h's EX_TEMPFAIL; nothing else exits with it.
 */
const RESTART_EXIT = 75;

async function server(ctx: Ctx): Promise<number> {
  const paths = harnessPaths(ctx.env);
  const startedBy = ctx.env[SUPERVISOR_ENV];
  return startedBy === undefined ? serve(ctx, paths) : serveUnderLaunchd(ctx, paths, startedBy);
}

/**
 * `--server` started by launchd (persistent-macos R12, R13, R19): a crash loop ended by an exit 0, which launchd leaves
 * alone; SIGUSR2 a stop that exits 75, which it starts again. A stop that was asked for exits so even when its clean-up
 * failed, or launchd would undo the stop; the daemon has logged that failure (daemon.stop_failed).
 */
async function serveUnderLaunchd(ctx: Ctx, paths: HarnessPaths, startedBy: string): Promise<number> {
  const starts = new ServiceStarts({ paths, logger: ctx.createLogger(paths), now: ctx.now });
  if ((await starts.begin()) === 'gave_up') return EXIT.ok;
  // The first request decides: a restart asked of a server already stopping does not bring it back.
  let first: 'stop' | 'restart' | undefined;
  let up: Promise<void> | undefined;
  const code = await serve(ctx, paths, {
    startedBy,
    up: () => {
      up = starts.up();
    },
    asked: (what) => {
      first ??= what;
    },
  });
  await up;
  // A start that failed by itself, never asked to stop, keeps its place in the count.
  if (code !== EXIT.ok) return code;
  await starts.asked();
  return first === 'restart' ? RESTART_EXIT : EXIT.ok;
}

/** What launchd's server does besides (serveUnderLaunchd). */
interface UnderLaunchd {
  readonly startedBy: string;
  /** The daemon answers. Not waited for: the stop's outcome must be listened to from its start. */
  readonly up: () => void;
  /** A signal asked it to stop, or to stop and be started again. */
  readonly asked: (what: 'stop' | 'restart') => void;
}

/** The shutdown signals listened to from now on, those that come before `listener` is given kept for it. */
function keptSignals(ctx: Ctx): (listener: (signal: ShutdownSignal) => void) => void {
  const kept: ShutdownSignal[] = [];
  let deliver = (signal: ShutdownSignal): void => {
    kept.push(signal);
  };
  ctx.shutdownSignals((signal) => {
    deliver(signal);
  });
  return (listener) => {
    deliver = listener;
    kept.splice(0).forEach(listener);
  };
}

async function serve(ctx: Ctx, paths: HarnessPaths, launchd?: UnderLaunchd): Promise<number> {
  // Read before anything starts: a lifetime the environment gets wrong fails the start, naming it (R4, R6).
  let lifetime: LifetimeOptions;
  try {
    lifetime = lifetimeFrom(ctx.env, ctx.processRunning);
  } catch (error) {
    if (!(error instanceof LifetimeEnvInvalid)) throw error;
    ctx.stderr(`✗ ${error.message}\n`);
    return EXIT.failed;
  }
  const logger = ctx.createLogger(paths);
  // Under launchd a signal is taken from before the start: daemon.json names the daemon before startDaemon returns, and
  // a SIGTERM with no handler then would end the process as a crash, which launchd starts again.
  const signals = launchd === undefined ? undefined : keptSignals(ctx);
  const daemon = await ctx.startDaemon({
    paths,
    root: ctx.root,
    version: ctx.version,
    build: ctx.build,
    pid: ctx.pid,
    logger,
    dependencies: ctx.dependencies(paths, logger),
    heartbeatMs: 10_000,
    // The one chat bound: the agents' HarnessClient and the agent suite's margin check (prompt-prefix R14) read it too.
    chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
    schedule: timerSchedule,
    // The portal's page, read at start from this installation (docs/plans/archive/portal.md R2).
    portal: portalFolders(ctx.root),
    lifetime,
    ...(launchd === undefined ? {} : { startedBy: launchd.startedBy }),
  });
  ctx.stdout(
    `asha ${ctx.version} serving on 127.0.0.1:${String(daemon.port)} (pid ${String(ctx.pid)}); home ${paths.home}\n`,
  );
  // The handlers stay installed until the process exits. Every signal goes to the daemon's one stop trigger
  // (docs/plans/archive/portal.md R14), as the portal's POST /v1/stop does: the first starts the stop; any later one — a second
  // Ctrl-C, a shutdown during `asha --stop`, the terminal closing, a stop the page began — is logged and changes nothing.
  (signals ?? ctx.shutdownSignals)((signal) => {
    launchd?.asked('stop');
    daemon.requestStop({ source: 'signal', signal });
  });
  if (launchd !== undefined) {
    ctx.service.restartSignal(() => {
      launchd.asked('restart');
      daemon.requestStop({ source: 'signal', signal: 'SIGUSR2' });
    });
    launchd.up();
  }
  // Settles when the stop settles, whoever began it: --server then exits 0, or with the stop's failure. Either way the
  // process must then end by itself; one still held past the bound logs what holds it and exits (exit-hold.ts).
  try {
    await daemon.stopped;
  } catch (error) {
    if (launchd === undefined) throw error;
  } finally {
    ctx.exitWhenHeld(logger);
  }
  return EXIT.ok;
}

/**
 * `asha --portal` (docs/plans/archive/portal.md R1): the daemon found or started as a message finds it; the forwarding page
 * written to ASHA_HOME/portal.html — its only content a script sending the browser to the daemon's page with the
 * credential and the user ID in the URL fragment, which no request carries — then `open` on that file, bounded by
 * PORTAL_OPEN_MS. The credential is in no output, no process's arguments and no log record.
 */
async function portal(ctx: Ctx, user: string): Promise<number> {
  const daemon = await runningDaemon(ctx);
  if (daemon === undefined) return EXIT.failed;
  return openForwarded(ctx, daemon, {
    path: '/',
    fragment: { c: daemon.credential, u: user },
    title: 'asha portal',
    label: 'portal',
  });
}

/**
 * `asha --app <slug>` (docs/plans/archive/applications.md R57; docs/plans/chat.md R3, R4): the daemon found or started
 * as --portal finds it, its applications read from `GET /v1/apps` (bounded as the workflows listing is), a slug it does
 * not serve refused naming those it does; then a one-time opening code asked of `POST /v1/apps/open` with the daemon's
 * key, and the page opened at `/apps/<slug>/` through the same forwarding file with that code in its fragment and
 * nothing else: the page trades it for a key of its own and never holds the daemon's. An application with an API always
 * uses this Mac's account, so `user=` for it is refused (exit 2) and none is sent, the login name settling nothing
 * here: a login name that gives no user ID is the daemon's refusal to word, which names it and does not offer `user=`.
 * Any other application is asked for `given` or, without it, the login name's default user (settled here, once it is
 * known to be wanted, with its note or its refusal).
 */
async function openApp(ctx: Ctx, slug: string, given: string | undefined): Promise<number> {
  const daemon = await runningDaemon(ctx);
  if (daemon === undefined) return EXIT.failed;
  const listing = await appsListing(ctx, daemon);
  if (typeof listing === 'number') return listing;
  const app = listing.apps.find((a) => a.slug === slug);
  if (app === undefined) {
    const known = listing.apps.map((a) => a.slug).join(', ');
    ctx.stderr(`✗ no application named ${slug}: the daemon serves ${known === '' ? 'none' : known}\n`);
    return EXIT.failed;
  }
  if (app.api !== undefined && given !== undefined) {
    ctx.stderr(`✗ ${app.title} always uses this Mac's account; leave out user=\n`);
    return EXIT.usage;
  }
  const user = app.api === undefined ? (given ?? defaultUser(ctx)) : undefined;
  if (app.api === undefined && user === undefined) return EXIT.failed;
  const code = await openingCode(ctx, daemon, user === undefined ? { app: slug } : { app: slug, user });
  if (typeof code === 'number') return code;
  return openForwarded(ctx, daemon, {
    path: `/apps/${slug}/`,
    fragment: { o: code },
    title: 'asha app',
    label: 'app',
  });
}

/** An opening code as the daemon makes it: 64 lowercase hex characters (R3). */
const OPENING_CODE = /^[0-9a-f]{64}$/;

/**
 * The one-time opening code `POST /v1/apps/open` gives for `request`, with the daemon's key as the bearer, bounded as
 * the listing is; or the exit code once a failure is printed. The code is never printed or logged here.
 */
async function openingCode(
  ctx: Ctx,
  daemon: FoundDaemon,
  request: { readonly app: string; readonly user?: string },
): Promise<string | number> {
  const signal = withTimeout(ctx.timing.streamIdleMs, ctx.signal);
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.appsOpen}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${daemon.credential}`, 'content-type': 'application/json' },
      body: JSON.stringify(request),
      signal,
    });
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine('refused the application opening', response.status, await response.text()));
      return EXIT.failed;
    }
    const { code } = (await response.json()) as Partial<AppOpenResponse>;
    if (typeof code !== 'string' || !OPENING_CODE.test(code)) {
      ctx.stderr(`✗ the daemon did not answer an opening code for ${request.app}\n`);
      return EXIT.failed;
    }
    return code;
  } catch (error) {
    if (ctx.signal.aborted) return EXIT.interrupted;
    if (signal.aborted) {
      ctx.stderr(`✗ the application opening: no answer in ${String(ctx.timing.streamIdleMs)} ms\n`);
      return EXIT.failed;
    }
    throw error;
  }
}

/** The daemon's applications (R58), bounded by the stream idle bound; or the exit code once a failure is printed. */
async function appsListing(ctx: Ctx, daemon: FoundDaemon): Promise<AppsResponse | number> {
  const signal = withTimeout(ctx.timing.streamIdleMs, ctx.signal);
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.apps}`, {
      headers: { authorization: `Bearer ${daemon.credential}` },
      signal,
    });
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine('refused the applications listing', response.status, await response.text()));
      return EXIT.failed;
    }
    return (await response.json()) as AppsResponse;
  } catch (error) {
    if (ctx.signal.aborted) return EXIT.interrupted;
    if (signal.aborted) {
      ctx.stderr(`✗ the applications listing: no answer in ${String(ctx.timing.streamIdleMs)} ms\n`);
      return EXIT.failed;
    }
    throw error;
  }
}

/**
 * The forwarding page written to ASHA_HOME/portal.html, `0600`, sending the browser to `page.path` on the daemon with
 * `page.fragment`'s fields in the fragment (the portal's: the credential and the user ID; an application's: its opening
 * code alone); then `open` on it, bounded by PORTAL_OPEN_MS; `<label>: <address>` printed once it opened, else the ✗
 * line naming the file.
 */
async function openForwarded(
  ctx: Ctx,
  daemon: FoundDaemon,
  page: {
    readonly path: string;
    readonly fragment: Readonly<Record<string, string>>;
    readonly title: string;
    readonly label: string;
  },
): Promise<number> {
  const { portalFile } = harnessPaths(ctx.env);
  const fragment = new URLSearchParams(page.fragment).toString();
  const address = `http://127.0.0.1:${String(daemon.port)}${page.path}`;
  const target = JSON.stringify(`${address}#${fragment}`);
  await ctx.portal.writeFile(
    portalFile,
    `<!doctype html>\n<meta charset="utf-8">\n<title>${page.title}</title>\n<script>location.replace(${target});</script>\n`,
  );
  let reason: string;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const opened = ctx.portal.open(portalFile);
    const bound = new Promise<'timeout'>((resolveBound) => {
      timer = setTimeout(() => {
        resolveBound('timeout');
      }, PORTAL_OPEN_MS);
    });
    const exited = await Promise.race([opened.exited, bound]);
    if (exited === 0) {
      ctx.stdout(`${page.label}: ${address}\n`);
      return EXIT.ok;
    }
    if (exited === 'timeout') {
      opened.kill();
      reason = `open did not exit within ${String(PORTAL_OPEN_MS)} ms, and was killed`;
    } else reason = typeof exited === 'number' ? `open exited ${String(exited)}` : `open was ended by ${exited}`;
  } catch (error) {
    // `open` could not be spawned (not on PATH, say).
    reason = `open could not be started: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    clearTimeout(timer);
  }
  ctx.stderr(`✗ could not open a browser (${reason}); open ${portalFile} in one\n`);
  return EXIT.failed;
}

/** runCli's --start (idle-shutdown R8): any argument is a usage error, exit 2, with nothing read or started. */
async function runStart(ctx: Ctx, args: readonly string[]): Promise<number> {
  if (args.length > 0) {
    ctx.stderr(`--start takes nothing\n\n${USAGE}`);
    return EXIT.usage;
  }
  return start(ctx);
}

/**
 * `asha --start` (docs/plans/archive/idle-shutdown.md R8): the daemon found, or started in the background as a
 * message's auto-start starts it and waited for within serverStartMs; then one line naming it, and nothing opened, so
 * a terminal with no browser (SSH, a headless server) ends an update on success. A failure is the auto-start's own
 * line, naming the log, and exit 1.
 */
async function start(ctx: Ctx): Promise<number> {
  const daemon = await runningDaemon(ctx, true);
  if (daemon === undefined) return EXIT.failed;
  ctx.stdout(`asha is running (pid ${String(daemon.health.pid)}, version ${daemon.health.version})\n`);
  return EXIT.ok;
}

async function status(ctx: Ctx): Promise<number> {
  const found = await findDaemon(ctx, { warnStale: true, stopping: false });
  if (found.kind === 'failed') return EXIT.failed;
  if (found.kind === 'absent') {
    ctx.stdout('not running\n');
    for (const line of await serviceStatusLines(ctx, undefined)) ctx.stdout(`${line}\n`);
    return EXIT.failed;
  }
  // The true state, with "not running"'s exit code: it takes no new work (debt-paydown R16).
  if (found.kind === 'stopping') {
    ctx.stdout(`stopping (pid ${String(found.pid)})\n`);
    return EXIT.failed;
  }
  if (found.kind === 'legacy') throw new Error('findDaemon returned a legacy daemon without stopping');
  for (const line of [...statusLines(found.health, found.port), ...(await serviceStatusLines(ctx, found))])
    ctx.stdout(`${line}\n`);
  return EXIT.ok;
}

/** `--stop`: the server stopped and, with the service installed, what starts it again (persistent-macos R3). */
async function stop(ctx: Ctx): Promise<number> {
  const code = await stopServer(ctx);
  if (code === EXIT.ok && (await serviceInstalled(ctx)))
    ctx.stdout('it stays stopped until asha --start, or until this Mac restarts\n');
  return code;
}

export async function stopServer(ctx: Ctx): Promise<number> {
  // A daemon from before credentials is found too: stopping it is how it is replaced.
  const daemon = await findDaemon(ctx, { warnStale: false, stopping: true });
  if (daemon.kind === 'failed') return EXIT.failed;
  if (daemon.kind === 'absent') {
    const starting = await serviceStarting(ctx);
    if (starting === 'answers') return stopServer(ctx);
    if (starting === 'failed') return EXIT.failed;
    ctx.stdout('not running\n');
    return EXIT.ok;
  }
  // A daemon already stopping is sent no signal: its stop is under way, so this waits for it (debt-paydown R16).
  if (daemon.kind === 'stopping') {
    if (await stoppedWithin(ctx, daemon.pid)) {
      ctx.stdout(`stopped (pid ${String(daemon.pid)})\n`);
      return EXIT.ok;
    }
    ctx.stderr(stillRunningLine(daemon.pid, ctx.timing.serverStopMs, 'this --stop began waiting for its stop'));
    return EXIT.failed;
  }
  const pid = daemon.health.pid;
  ctx.kill(pid, 'SIGTERM');
  const deadline = ctx.now() + ctx.timing.serverStopMs;
  while (ctx.now() < deadline) {
    if (!ctx.isAlive(pid)) {
      ctx.stdout(`stopped (pid ${String(pid)})\n`);
      return EXIT.ok;
    }
    await ctx.sleep(ctx.timing.pollMs);
  }
  ctx.stderr(stillRunningLine(pid, ctx.timing.serverStopMs, 'SIGTERM'));
  return EXIT.failed;
}

/**
 * `--stop channel=<name>` (docs/plans/archive/portal-demo-stop.md R4): every agent on the channel stopped, then every model
 * server no agent needs, the daemon left running. Prints `stopped <handle>` per agent and `stopped the model server for
 * <model>` per server, then exits 0. No daemon running, no agent on the channel, or a failed stop: one ✗ line, exit 1.
 * It never starts a daemon: there would be nothing to stop.
 */
async function stopChannel(
  outer: Ctx,
  channel: string,
  options: { readonly quietWhenEmpty?: boolean } = {},
): Promise<number> {
  const ctx = outer;
  const daemon = await findDaemon(ctx, { warnStale: true, stopping: false });
  if (daemon.kind === 'failed') return EXIT.failed;
  if (daemon.kind === 'absent') {
    ctx.stderr('✗ no daemon is running\n');
    return EXIT.failed;
  }
  if (daemon.kind === 'stopping') {
    ctx.stderr(`✗ the daemon (pid ${String(daemon.pid)}) is stopping, which stops every channel's agents\n`);
    return EXIT.failed;
  }
  if (daemon.kind === 'legacy') {
    ctx.stderr(
      `✗ the daemon (pid ${String(daemon.health.pid)}) is from before credentials and cannot stop one channel; run asha --stop\n`,
    );
    return EXIT.failed;
  }
  // No interrupt ends a stop: it is what an interrupted workflow runs to stop its team (runWorkflow).
  const idle = idleAbort(ctx.timing.streamIdleMs, undefined);
  const controller = idle.controller;
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.channelStop}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.credential}` },
      body: JSON.stringify({ channel, source: 'cli' }),
      signal: controller.signal,
    });
    const refused = await stopRefused(ctx, response, channel, options.quietWhenEmpty === true);
    if (refused !== undefined) return refused;
    if (notEventStream(ctx, response, 'stop')) return EXIT.failed;
    const printer = new ChannelStopPrinter(ctx, channel);
    const events = sseEvents(present(response.body, 'the stop answer’s body, checked by stopRefused'), () => {
      idle.reset();
    });
    for await (const raw of events) {
      const code = printer.handle(raw as ChannelStopEvent);
      if (code !== undefined) return code;
    }
    return printer.ended();
  } catch (error) {
    if (streamCut(error)) {
      ctx.stderr(
        `✗ the daemon closed the stop of channel ${channel} before it was done (${String(streamCut(error))})\n`,
      );
      return EXIT.failed;
    }
    if (controller.signal.aborted) {
      ctx.stderr(silenceLine(ctx.timing.streamIdleMs));
      return EXIT.failed;
    }
    throw error;
  } finally {
    idle.dispose();
  }
}

/**
 * The stop's answer when it is no stream to follow (part of stopChannel): a 404, nothing on the channel — said, unless
 * a workflow's run is stopping what a failed launch or an interrupt left, where nothing left is nothing to say (R3) —
 * or any other refusal; undefined for a stream.
 */
async function stopRefused(
  ctx: Ctx,
  response: Response,
  channel: string,
  quietWhenEmpty: boolean,
): Promise<number | undefined> {
  if (response.status === 404) {
    if (quietWhenEmpty) return EXIT.ok;
    ctx.stderr(noAgentOnChannelLine(channel));
    return EXIT.failed;
  }
  if (!response.ok || response.body === null) {
    ctx.stderr(daemonRefusedLine('refused the stop', response.status, await response.text()));
    return EXIT.failed;
  }
  return undefined;
}

/**
 * A reply's returned files (agent-files R12a): handed to `onFiles` if given, else saved here. True once every
 * file handed off this way, or every one saved, failed none; false if any save failed.
 */
async function handedOrSaved(
  ctx: Ctx,
  daemon: FoundDaemon,
  channel: string,
  returned: readonly ReturnedFile[],
  onFiles: ((files: readonly ReturnedFile[], daemon: FoundDaemon) => void) | undefined,
): Promise<boolean> {
  if (onFiles !== undefined) {
    onFiles(returned, daemon);
    return true;
  }
  let allSaved = true;
  for (const file of returned) if (!(await saveReturned(ctx, daemon, channel, file))) allSaved = false;
  return allSaved;
}

/** converse's options, named here so postAndFollow can share the type. */
interface ConverseOptions {
  readonly printer: DeltaPrinter;
  readonly deltas: boolean;
  /** Files to attach (agent-files R1): `file=`'s, or a line's paths. */
  readonly attach?: AttachRequest;
  /**
   * Where the files of a reply to this conversation go instead of being saved here: the interactive session with its
   * view on saves them once the view has printed that reply (R12a).
   */
  readonly onFiles?: (files: readonly ReturnedFile[], daemon: FoundDaemon) => void;
  /** Each conversation event, after the tracker has printed it (a workflow's run watches for an ask, workflows R3). */
  readonly onEvent?: (event: ConversationEvent) => void;
  /** How a refusal for licences not agreed is asked about (licence-agreement R6): the session's reader, else confirm. */
  readonly ask?: AskYes;
}

/** converse's try block, once the message is posted: follows its conversation until it settles, or the turn closes. */
async function followConversation(
  ctx: Ctx,
  daemon: FoundDaemon,
  request: ConversationRequest,
  response: Response,
  idle: IdleAbort,
  options: ConverseOptions,
): Promise<number | LicencesRefused> {
  const { printer } = options;
  if (!response.ok || response.body === null) {
    ctx.stderr(daemonRefusedLine('rejected the message', response.status, await response.text()));
    return EXIT.failed;
  }
  if (notEventStream(ctx, response, 'message')) return EXIT.failed;
  const tracker = new ConversationTracker(ctx, {
    sameBuild: daemon.health.build === ctx.build,
    deltas: options.deltas ? printer : null,
  });
  const events = sseEvents(response.body, () => {
    idle.reset();
  });
  let settled: number | undefined;
  let filesFailed = false;
  for await (const event of events) {
    // A launch the message would make, refused for licences not agreed (licence-agreement R3): asked about, not printed.
    const refused = licencesRefusalOf(event);
    if (refused !== undefined) {
      printer.end();
      return new LicencesRefused(refused, daemon);
    }
    settled = tracker.handle(event as ConversationEvent);
    options.onEvent?.(event as ConversationEvent);
    // A reply's files, after its text: saved here, or handed to the session's view (agent-files R12a).
    const returned = returnedFiles(event as ConversationEvent);
    if (returned.length > 0 && !(await handedOrSaved(ctx, daemon, request.channel, returned, options.onFiles)))
      filesFailed = true;
    if (settled !== undefined) break;
  }
  printer.end();
  if (settled !== undefined) return filesFailed ? EXIT.failed : settled;
  ctx.stderr(CONVERSATION_CLOSED);
  return EXIT.failed;
}

/**
 * converse's prologue, once settled: the daemon, the request as it is sent — addressed (team-default-recipient R3–R6) —
 * and the message's uploaded attachments; or the exit code to return.
 */
type ConversePrep =
  | {
      readonly ok: true;
      readonly daemon: FoundDaemon;
      readonly request: ConversationRequest;
      readonly attachments: string | undefined;
    }
  | { readonly ok: false; readonly exitCode: number | LicencesRefused };

/**
 * converse's prologue: reads the message's files (R2), finds or starts the daemon, and uploads the files to it.
 * Nothing is posted yet.
 */
async function prepareConversation(
  ctx: Ctx,
  request: ConversationRequest,
  options: ConverseOptions,
): Promise<ConversePrep> {
  // A message's files are read before anything is sent: a file= that cannot attach refuses the message (R2).
  const files =
    options.attach === undefined
      ? []
      : await readMessageFiles(ctx, options.attach, pathContext(ctx, harnessPaths(ctx.env).home));
  if (files === undefined) return { ok: false, exitCode: EXIT.failed };
  const daemon = await runningDaemon(ctx);
  if (daemon === undefined) {
    for (const f of files) await f.close();
    return { ok: false, exitCode: ctx.signal.aborted ? EXIT.interrupted : EXIT.failed };
  }
  // Addressed before any file is uploaded: a message refused for an ambiguous default leaves nothing behind (R5).
  const addressed = await addressedRequest(ctx, daemon, request);
  if (typeof addressed === 'number') {
    for (const f of files) await f.close();
    return { ok: false, exitCode: addressed };
  }
  if (files.length === 0) return { ok: true, daemon, request: addressed, attachments: undefined };
  const attach = present(options.attach, 'options.attach, since files is non-empty only when it was given');
  const uploaded = await attachFiles(ctx, daemon, addressed, files, attach.kind === 'files');
  if (uploaded instanceof LicencesRefused) return { ok: false, exitCode: uploaded };
  if (uploaded === 'failed') return { ok: false, exitCode: ctx.signal.aborted ? EXIT.interrupted : EXIT.failed };
  return { ok: true, daemon, request: addressed, attachments: uploaded };
}

/** The request without its `to`: a message to everyone (team-default-recipient R4). */
function toEveryone(request: ConversationRequest): ConversationRequest {
  return Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'to')) as ConversationRequest;
}

/**
 * The telemetry answer's agents, when each is what this build reads (a `handle`, and its `team`, `teamEntry` and
 * `entry`); undefined otherwise — a daemon of an older build lists them without the last two.
 */
function candidatesOf(answer: unknown): readonly RecipientCandidate[] | undefined {
  const agents = (answer as { agents?: unknown } | null)?.agents;
  if (!Array.isArray(agents)) return undefined;
  const fits = agents.every((a: unknown) => {
    const o = a as Record<string, unknown> | null;
    return (
      o !== null &&
      typeof o['handle'] === 'string' &&
      (o['team'] === null || typeof o['team'] === 'string') &&
      (o['teamEntry'] === null || typeof o['teamEntry'] === 'string') &&
      typeof o['entry'] === 'boolean'
    );
  });
  return fits ? (agents as TelemetryResponse['agents']) : undefined;
}

/**
 * The channel's online agents, from the daemon's telemetry answer (portal R10), bounded by the stream idle bound; or the
 * exit code once its refusal, its silence past the bound, or an answer of another build is printed.
 */
async function channelCandidates(
  ctx: Ctx,
  daemon: FoundDaemon,
  channel: string,
): Promise<readonly RecipientCandidate[] | number> {
  const signal = withTimeout(ctx.timing.streamIdleMs, ctx.signal);
  try {
    const response = await ctx.fetch(
      `http://127.0.0.1:${String(daemon.port)}${Routes.telemetry}?channel=${encodeURIComponent(channel)}`,
      { headers: { authorization: `Bearer ${daemon.credential}` }, signal },
    );
    if (!response.ok) {
      ctx.stderr(daemonRefusedLine("refused the channel's agents", response.status, await response.text()));
      return EXIT.failed;
    }
    const text = await response.text();
    let answer: unknown;
    try {
      answer = JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      ctx.stderr(`✗ the daemon listed channel ${channel}'s agents in an answer that is not JSON: ${error.message}\n`);
      return EXIT.failed;
    }
    const candidates = candidatesOf(answer);
    if (candidates === undefined) {
      ctx.stderr(
        `✗ the daemon listed channel ${channel}'s agents without their teams' entries: it runs a different build than this asha. Run asha --stop to use this build.\n`,
      );
      return EXIT.failed;
    }
    return candidates;
  } catch (error) {
    if (ctx.signal.aborted) return EXIT.interrupted;
    // Not interrupted, so its bound passed.
    if (signal.aborted) {
      ctx.stderr(`✗ channel ${channel}'s agents: no answer in ${String(ctx.timing.streamIdleMs)} ms\n`);
      return EXIT.failed;
    }
    throw error;
  }
}

/**
 * The request as it is sent (docs/plans/archive/team-default-recipient.md R3–R6): `to=everyone` sends it to everyone; a
 * message that names no addressee — no `to=`, `topic=`, `recipe=` or `conversation=` — goes to the entry member of the
 * one team online on its channel, said with --verbose, or to everyone when no team is online or the team's entry is
 * everyone. More than one team or agent it could mean, or a team whose entry member is not online, refuses it, naming
 * the choices. Else the exit code once that is printed.
 */
async function addressedRequest(
  ctx: Ctx,
  daemon: FoundDaemon,
  request: ConversationRequest,
): Promise<ConversationRequest | number> {
  if (request.to === EVERYONE) return toEveryone(request);
  const named = [request.to, request.topic, request.recipe, request.conversation].some((v) => v !== undefined);
  if (named) return request;
  const candidates = await channelCandidates(ctx, daemon, request.channel);
  if (typeof candidates === 'number') return candidates;
  const recipient = defaultRecipient(candidates);
  switch (recipient.kind) {
    case 'everyone':
      return request;
    case 'agent':
      ctx.progress(`→ to ${recipient.handle}, team ${recipient.team}'s entry (to=${EVERYONE} sends to every agent)\n`);
      return { ...request, to: recipient.handle };
    case 'absent':
      ctx.stderr(
        `✗ team ${recipient.team}'s entry member ${recipient.entry} is not online on channel ${request.channel}: name the agent with to=<handle>, or send to=${EVERYONE}\n`,
      );
      return EXIT.usage;
    case 'ambiguous': {
      // A team whose entry is everyone already names it: listed once (the short code review's R1-DESIGN-002).
      const choices = [...new Set([...recipient.choices, EVERYONE])].map((c) => `to=${c}`).join(', ');
      ctx.stderr(
        `✗ the message names no agent and channel ${request.channel} has more than one it could mean: choose one of ${choices}\n`,
      );
      return EXIT.usage;
    }
  }
}

/**
 * Posts one message and follows its conversation until it settles; returns the exit code. When `ctx.signal` aborts,
 * the request is abandoned and EXIT.interrupted returned, with nothing printed. `printer` prints the models' output
 * as it streams (with --verbose) and ends its open line before anything else is printed: one per command or session,
 * so a channel view printing beside the conversation shares it. `deltas`: false where another view prints the
 * deltas (--interactive's /watch on, model-streaming R7).
 */
export async function converse(outer: Ctx, request: ConversationRequest, options: ConverseOptions): Promise<number> {
  const ctx = options.printer.around(outer);
  // A launch the message makes, refused for licences not agreed, is asked about and the message — its files read,
  // its space made ready and uploaded again — sent once more (licence-agreement R6).
  return withLicences(ctx, () => converseOnce(ctx, request, options), options.ask);
}

/** converse's one attempt: its exit code, or the refusal of the launch it would make (licence-agreement R3). */
async function converseOnce(
  ctx: Ctx,
  request: ConversationRequest,
  options: ConverseOptions,
): Promise<number | LicencesRefused> {
  const prepared = await prepareConversation(ctx, request, options);
  if (!prepared.ok) return prepared.exitCode;
  const { daemon, attachments, request: sent } = prepared;
  const idle = idleAbort(ctx.timing.streamIdleMs, ctx.signal);
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.conversations}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.credential}` },
      body: JSON.stringify(attachments === undefined ? sent : { ...sent, attachments }),
      signal: idle.controller.signal,
    });
    return await followConversation(ctx, daemon, sent, response, idle, options);
  } catch (error) {
    if (ctx.signal.aborted) return EXIT.interrupted;
    if (streamCut(error)) {
      ctx.stderr(`${CONVERSATION_CLOSED.slice(0, -1)} (${String(streamCut(error))})\n`);
      return EXIT.failed;
    }
    if (idle.controller.signal.aborted) {
      ctx.stderr(silenceLine(ctx.timing.streamIdleMs));
      return EXIT.failed;
    }
    throw error;
  } finally {
    idle.dispose();
  }
}

/**
 * A message's files sent to the daemon (agent-files R3a, R7, R8, R11): the channel's space made ready, the cloud
 * warning said for each cloud-granted agent before any byte leaves, the bounds checked against the space's usage, then
 * one upload. Its id, or 'failed' once a refusal is printed; every file's descriptor is closed either way.
 */
async function attachFiles(
  ctx: Ctx,
  daemon: FoundDaemon,
  request: ConversationRequest,
  files: OpenAttachment[],
  strict: boolean,
): Promise<string | undefined | LicencesRefused> {
  try {
    const space = await prepareSpace(
      ctx,
      daemon,
      {
        channel: request.channel,
        ...(request.recipe === undefined ? {} : { recipe: request.recipe }),
        ...(request.rungs === undefined ? {} : { rungs: request.rungs }),
      },
      sseEvents,
    );
    if (space === undefined) return 'failed';
    if (space instanceof LicencesRefused) return space;
    for (const agent of space.cloudAgents) ctx.stderr(cloudWarning(agent, request.channel));
    const fitting = await withinBounds(ctx, files, space, request.channel, strict);
    if (fitting === undefined) return 'failed';
    if (fitting.length === 0) return undefined;
    const user = present(request.user, 'request.user, set by every caller of converse() before this point');
    const answer = await upload(ctx, daemon, { channel: request.channel, user, files: fitting });
    if (answer === undefined) return 'failed';
    // Only with --verbose (the owner's answer to question 4): the daemon's files.attached record is kept either way.
    answer.files.forEach((f, i) => {
      ctx.progress(attachedLine(present(fitting[i], 'the fitting file at this upload answer’s index').shown, f));
    });
    return answer.upload;
  } finally {
    for (const f of files) await f.close();
  }
}

/**
 * Launches a recipe's agent, printing its handle, or every member of a team, printing each handle as it comes
 * online (collaborating-agents R5); exits non-zero, naming the member and why, when any fails to start.
 *
 * To a daemon of its own build it sends `followResent` (agent-persistence R9 (h), (i)): a persisted agent's launch
 * that re-sends users' messages from before a restart then streams each re-sent conversation, and this command
 * prints `› resuming your message from <savedAt>` for each — always, with or without --verbose — and its replies on
 * stdout as a message command prints its own, reading the stream to its end, bounded by the stream's inactivity
 * bound; it exits 0 at the stream's end after `launched`, 1 when the stream goes silent, is cut or ends with an
 * error. An older daemon's closed body would refuse the field, so another build is not asked, and its launch
 * returns at `launched` as ever.
 */
async function launch(
  outer: Ctx,
  what: { readonly recipe: string } | { readonly team: string },
  channel: string,
  rungs: LaunchRungs,
): Promise<number> {
  const printer = new DeltaPrinter(outer.progress);
  const ctx = printer.around(outer);
  // Refused for licences not agreed, it is asked about and launched once more (licence-agreement R6).
  return withLicences(ctx, () => launchOnce(ctx, printer, what, channel, rungs));
}

/** launch's one attempt: its exit code, or its refusal for licences not agreed (licence-agreement R3). */
async function launchOnce(
  ctx: Ctx,
  printer: DeltaPrinter,
  what: { readonly recipe: string } | { readonly team: string },
  channel: string,
  rungs: LaunchRungs,
): Promise<number | LicencesRefused> {
  const team = 'team' in what;
  const daemon = await runningDaemon(ctx);
  if (daemon === undefined) return EXIT.failed;
  const follow = daemon.health.build === ctx.build;
  // Aborted by the stream's silence or by ctx.signal — an interrupt of --run-workflow during its team's launch
  // (workflows R3; the code review of text-to-image step 4, R1-DESIGN-003: the launch read only its idle timer, so
  // Ctrl-C did nothing until the launch ended).
  const idle = idleAbort(ctx.timing.streamIdleMs, ctx.signal);
  const controller = idle.controller;
  const launchPrinter = new LaunchPrinter(ctx, printer, { team, follow });
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.agents}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${daemon.credential}` },
      body: JSON.stringify({ ...what, channel, ...(follow ? { followResent: true } : {}), ...rungsBody(rungs) }),
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      ctx.stderr(daemonRefusedLine('refused the launch', response.status, await response.text()));
      return EXIT.failed;
    }
    if (notEventStream(ctx, response, 'launch')) return EXIT.failed;
    const events = sseEvents(response.body, () => {
      idle.reset();
    });
    return await launchEvents(events, launchPrinter, daemon);
  } catch (error) {
    // The interrupt first: its caller says what it stops (runWorkflow's line), so nothing is printed here.
    if (ctx.signal.aborted) return EXIT.interrupted;
    if (streamCut(error)) {
      ctx.stderr(`${LAUNCH_CLOSED.slice(0, -1)} (${String(streamCut(error))})\n`);
      return EXIT.failed;
    }
    if (controller.signal.aborted) {
      ctx.stderr(silenceLine(ctx.timing.streamIdleMs));
      return EXIT.failed;
    }
    throw error;
  } finally {
    idle.dispose();
  }
}

/**
 * launchOnce's events, each printed until the launch is over or the stream ends: its exit code, or its refusal for
 * licences not agreed (licence-agreement R3), which is asked about, not printed. Extracted to keep launchOnce's
 * complexity in bound.
 */
async function launchEvents(
  events: AsyncIterable<unknown>,
  launchPrinter: LaunchPrinter,
  daemon: FoundDaemon,
): Promise<number | LicencesRefused> {
  for await (const raw of events) {
    const refused = licencesRefusalOf(raw);
    if (refused !== undefined) return new LicencesRefused(refused, daemon);
    const code = launchPrinter.handle(raw as LaunchEvent);
    if (code !== undefined) return code;
  }
  return launchPrinter.ended();
}

/**
 * The socket's cause when the daemon's end of a stream went away mid-body (the daemon stopped or crashed): fetch
 * throws TypeError "terminated" with an undici socket error as its cause. Any other error is not this.
 */
export function streamCut(error: unknown): string | undefined {
  if (!(error instanceof TypeError) || error.message !== 'terminated') return undefined;
  const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
  return cause?.code === 'UND_ERR_SOCKET' ? String(cause.message) : undefined;
}

async function watch(outer: Ctx, channel: string): Promise<number> {
  // With --verbose the models' output is printed on stderr as it streams (model-streaming R7); stdout is unchanged.
  const printer = new DeltaPrinter(outer.progress);
  const ctx = printer.around(outer);
  const controller = new AbortController();
  const unsubscribe = ctx.shutdownSignals(() => {
    controller.abort();
  });
  try {
    const watchPrinter = new WatchPrinter(ctx, printer, '; Ctrl-C to stop');
    const ended = await followChannel({ ...ctx, signal: controller.signal }, channel, (event) => {
      watchPrinter.handle(event);
    });
    printer.end();
    // Ctrl-C is how a watch normally ends.
    return ended === 'stopped' ? EXIT.ok : EXIT.failed;
  } finally {
    unsubscribe();
  }
}

/**
 * Follows the channel stream (`GET /v1/channel`), finding or starting the daemon first and handing each event to
 * `onEvent`, until `ctx.signal` aborts ('stopped') or the stream ends with an error event, ends, is cut or goes
 * silent past streamIdleMs ('failed', already reported on stderr).
 */
export async function followChannel(
  ctx: Ctx,
  channel: string,
  onEvent: (event: Exclude<WatchEvent, { type: 'error' }>) => void,
): Promise<'stopped' | 'failed'> {
  const daemon = await runningDaemon(ctx);
  if (daemon === undefined) return ctx.signal.aborted ? 'stopped' : 'failed';

  const idle = idleAbort(ctx.timing.streamIdleMs, ctx.signal);
  const controller = idle.controller;
  try {
    const url = `http://127.0.0.1:${String(daemon.port)}${Routes.channel}?name=${encodeURIComponent(channel)}`;
    const response = await ctx.fetch(url, {
      headers: { authorization: `Bearer ${daemon.credential}` },
      signal: controller.signal,
    });
    if (!response.ok || response.body === null) {
      ctx.stderr(`✗ the daemon refused the watch: HTTP ${String(response.status)}: ${await response.text()}\n`);
      return 'failed';
    }
    if (notEventStream(ctx, response, 'watch')) return 'failed';
    const events = sseEvents(response.body, () => {
      idle.reset();
    });
    for await (const raw of events) {
      const event = raw as WatchEvent;
      if (event.type === 'error') {
        // The daemon ended the watch, saying why: this watcher fell behind (slow_reader, model-streaming R6).
        ctx.stderr(errorLine(event));
        return 'failed';
      }
      onEvent(event);
    }
    ctx.stderr(WATCH_CLOSED);
    return 'failed';
  } catch (error) {
    if (ctx.signal.aborted) return 'stopped';
    if (streamCut(error)) {
      ctx.stderr(`${WATCH_CLOSED.slice(0, -1)} (${String(streamCut(error))})\n`);
      return 'failed';
    }
    if (controller.signal.aborted) {
      ctx.stderr(silenceLine(ctx.timing.streamIdleMs));
      return 'failed';
    }
    throw error;
  } finally {
    idle.dispose();
  }
}

export interface FoundDaemon {
  readonly kind: 'running';
  readonly port: number;
  /** The control credential from daemon.json, sent on every request. */
  readonly credential: string;
  readonly health: HealthResponse;
}

/**
 * What `findDaemon` found. `absent`: no daemon.json, or its daemon no longer
 * answers. `failed`: a problem already reported on stderr, which the command
 * must not paper over by starting a second daemon.
 */
type DaemonLookup =
  | FoundDaemon
  | { readonly kind: 'absent' }
  | { readonly kind: 'failed' }
  /** A daemon from before credentials; returned only to --stop. */
  | { readonly kind: 'legacy'; readonly port: number; readonly health: HealthResponse }
  /**
   * A live asha daemon that is stopping (debt-paydown R15): daemon.json says `stopping: true`, or its health answers
   * 503 with reason `stopping`. Only --status, --stop and a start's poll see it; every other command waits for it to
   * stop first (findDaemonAfterStop).
   */
  | { readonly kind: 'stopping'; readonly pid: number };

/** What a command other than --status, --stop and a start's poll sees: a stopping daemon has been waited out. */
export type SettledLookup = Exclude<DaemonLookup, { readonly kind: 'stopping' }>;

interface FindOptions {
  /** Warn when the daemon runs a different build than this CLI (not for --stop, where stopping it is the fix). */
  readonly warnStale: boolean;
  /** For --stop: a daemon from before credentials is returned (to be stopped) rather than refused. */
  readonly stopping: boolean;
}

/** daemon.json as written by a daemon from before credentials: `{pid, port}`. */
interface LegacyDaemonFile {
  readonly pid: number;
  readonly port: number;
}

/**
 * `JSON.stringify`'s declared type claims it always returns `string`; at runtime it returns `undefined` for a
 * value JSON cannot represent (`undefined` itself, a function, a symbol) — the hole this corrects, so parseDaemonFile's
 * `?? 'missing'` fallbacks are checked as the real possibility they are, not reported as unreachable.
 */
function stringifyMaybe(value: unknown): string | undefined {
  return JSON.stringify(value);
}

/** parseDaemonFile's result: the parsed file, or what is wrong with it. */
type DaemonFileResult = DaemonFile | LegacyDaemonFile | string;

/** parseDaemonFile's error, typed as its result (see messageArgsProblem on why every return must go through one). */
function daemonFileProblem(message: string): DaemonFileResult {
  return message;
}

/** parseDaemonFile's success, typed the same way as daemonFileProblem. */
function daemonFileOk(file: DaemonFile | LegacyDaemonFile): DaemonFileResult {
  return file;
}

/** The daemon file's content, or what is wrong with it. `stopping`, when present, is exactly true (debt-paydown R15). */
export function parseDaemonFile(text: string): DaemonFileResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return daemonFileProblem('it is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return daemonFileProblem('it is not a JSON object');
  const { pid, port, credential, stopping } = parsed as {
    pid?: unknown;
    port?: unknown;
    credential?: unknown;
    stopping?: unknown;
  };
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0)
    return daemonFileProblem(`pid is not a process id (${stringifyMaybe(pid) ?? 'missing'})`);
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65_535)
    return daemonFileProblem(`port is not a TCP port (${stringifyMaybe(port) ?? 'missing'})`);
  if (stopping !== undefined && stopping !== true)
    return daemonFileProblem(`stopping is not true (${JSON.stringify(stopping)})`);
  if (credential === undefined) return daemonFileOk({ pid, port });
  if (typeof credential !== 'string' || !/^[\x21-\x7e]+$/.test(credential))
    return daemonFileProblem('credential is not a non-empty string of printable characters');
  return daemonFileOk({ pid, port, credential, ...(stopping === true ? { stopping } : {}) });
}

/**
 * Prints `note` about the stale daemon file on `port`, unless one was printed for that port in this command or
 * session (Ctx.notedStalePorts): a start reads the file on every poll until the new daemon rewrites it.
 */
function noteStaleFile(ctx: Ctx, port: number, note: string): void {
  if (!ctx.notedStalePorts.has(port)) ctx.stderr(note);
  ctx.notedStalePorts.add(port);
}

/** findDaemon's fetch of the health route failed: interrupted, or the daemon no longer answers (a stale file). */
function healthFetchFailed(ctx: Ctx, file: DaemonFile | LegacyDaemonFile, error: unknown): DaemonLookup {
  // Interrupted: the command is ending, and the daemon is no more absent than before.
  if (ctx.signal.aborted) return { kind: 'failed' };
  // A daemon file whose daemon no longer answers (killed without shutting
  // down). Reported, then treated as not running; a new daemon replaces it.
  noteStaleFile(
    ctx,
    file.port,
    `(daemon file names port ${String(file.port)}, which did not answer: ${(error as Error).message})\n`,
  );
  return { kind: 'absent' };
}

/** findDaemon's lookup once the health route has answered, ok or not: the 401 and 503 it reads specially. */
async function healthResponseLookup(
  ctx: Ctx,
  options: FindOptions,
  paths: HarnessPaths,
  file: DaemonFile | LegacyDaemonFile,
  credential: string | undefined,
  response: Response,
): Promise<DaemonLookup> {
  if (credential !== undefined && response.status === 401) {
    // The file's daemon is dead and another server took its port: the file is stale, and a new daemon replaces it
    // (the pid lock of a dead process is cleared on start). Without this, every command, --stop too, failed until
    // the user removed the file by hand (control-api-auth completion review, F1).
    if (!ctx.isAlive(file.pid)) {
      noteStaleFile(
        ctx,
        file.port,
        `(daemon file names pid ${String(file.pid)}, which is not running; port ${String(file.port)} now belongs to another server)\n`,
      );
      return { kind: 'absent' };
    }
    // A daemon answers but refuses this credential: never "not running", which would start a second daemon against the held lock.
    ctx.stderr(
      `✗ the daemon on port ${String(file.port)} refused the credential in ${paths.daemonFile} (HTTP 401), so that file is not this daemon's. ` +
        `If no asha daemon is running for this home, remove the file.\n`,
    );
    return { kind: 'failed' };
  }
  if (!response.ok) {
    // A stopping daemon answers every /v1/ request 503 with reason stopping (R15): read before its file says so.
    if (response.status === 503 && (await stoppingRefusal(response)) && (await isStoppingDaemon(ctx, file.pid)))
      return { kind: 'stopping', pid: file.pid };
    return { kind: 'absent' };
  }
  return healthLookup(ctx, options, file, credential, response);
}

/** findDaemon's lookup once the health route has answered ok: legacy, stale-build-warned, or running. */
async function healthLookup(
  ctx: Ctx,
  options: FindOptions,
  file: DaemonFile | LegacyDaemonFile,
  credential: string | undefined,
  response: Response,
): Promise<DaemonLookup> {
  // A daemon from before build tracking reports neither field: it is certainly another build.
  const reported = (await response.json()) as Omit<HealthResponse, 'build' | 'startedAt'> &
    Partial<Pick<HealthResponse, 'build' | 'startedAt'>>;
  const health: HealthResponse = {
    ...reported,
    build: reported.build ?? 'unknown, from before builds were tracked',
    startedAt: reported.startedAt ?? 'at an unknown time',
  };
  if (credential === undefined) {
    // A daemon from before credentials answered without one (R4).
    if (options.stopping) return { kind: 'legacy', port: file.port, health };
    ctx.stderr(
      `✗ the running daemon (pid ${String(health.pid)}, port ${String(file.port)}) predates credentials: it serves its API to any local process. ` +
        `Run asha --stop to replace it with this build.\n`,
    );
    return { kind: 'failed' };
  }
  if (options.warnStale && health.build !== ctx.build && !ctx.warnedBuilds.has(health.build)) {
    // Always shown, --verbose or not: answers from old code look like a bug in the new code. Once per build in a
    // command or an interactive session, so it does not bury the replies; a daemon of yet another build is news.
    ctx.warnedBuilds.add(health.build);
    ctx.stderr(
      `⚠ the running daemon (pid ${String(health.pid)}, started ${health.startedAt}) runs a different build (${health.build}) ` +
        `than this asha (${ctx.build}), and so do its agents. Run asha ${health.supervisor === undefined ? '--stop' : '--restart'} to use this build.\n`,
    );
  }
  return { kind: 'running', port: file.port, credential, health };
}

/**
 * The running daemon, found through daemon.json and authenticated with its
 * credential; see DaemonLookup. With `warnStale`, says so when it runs a
 * different build than this CLI. Exported for `asha --cloud status`, which reports a daemon that is stopping rather
 * than waiting for it (findDaemonAfterStop).
 */
export async function findDaemon(ctx: Ctx, options: FindOptions): Promise<DaemonLookup> {
  const paths = harnessPaths(ctx.env);
  let text: string;
  try {
    text = await readFile(paths.daemonFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'absent' };
    throw error;
  }
  const file = parseDaemonFile(text);
  if (typeof file === 'string') {
    ctx.stderr(
      `✗ ${paths.daemonFile} cannot be read as a daemon file: ${file}. If no asha daemon is running for this home, remove it.\n`,
    );
    return { kind: 'failed' };
  }
  const credential = 'credential' in file ? file.credential : undefined;
  // A daemon that has begun to stop says so in its file until it releases its lock (debt-paydown R14, R15).
  if ('stopping' in file && file.stopping === true)
    return (await isStoppingDaemon(ctx, file.pid)) ? { kind: 'stopping', pid: file.pid } : { kind: 'absent' };
  let response: Response;
  try {
    response = await ctx.fetch(`http://127.0.0.1:${String(file.port)}${Routes.health}`, {
      ...(credential === undefined ? {} : { headers: { authorization: `Bearer ${credential}` } }),
      signal: withTimeout(HEALTH_TIMEOUT_MS, ctx.signal),
    });
  } catch (error) {
    return healthFetchFailed(ctx, file, error);
  }
  return healthResponseLookup(ctx, options, paths, file, credential, response);
}

/** Whether a 503's body is the stopping daemon's refusal, `reason: 'stopping'`; a body that is not JSON is not. */
async function stoppingRefusal(response: Response): Promise<boolean> {
  const text = await response.text();
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null && (body as { reason?: unknown }).reason === 'stopping';
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

/** The command line an asha daemon runs with: `node …/dist/src/cli/main.js --server` (a checkout or a Homebrew keg). */
const DAEMON_COMMAND = /\/dist\/src\/cli\/main\.js --server$/;

/**
 * Whether `pid` is alive and an asha daemon (R15): a file saying stopping whose pid is dead, or was reused by another
 * program after a crash or a reboot, is no daemon at all, and never a 90 s wait.
 */
async function isStoppingDaemon(ctx: Ctx, pid: number): Promise<boolean> {
  if (!ctx.isAlive(pid)) return false;
  const command = await ctx.processCommand(pid);
  return command !== null && DAEMON_COMMAND.test(command);
}

/** Polls every pollMs until `pid` has exited, up to serverStopMs: whether it did. */
export async function stoppedWithin(ctx: Ctx, pid: number): Promise<boolean> {
  const deadline = ctx.now() + ctx.timing.serverStopMs;
  while (ctx.now() < deadline) {
    if (!ctx.isAlive(pid)) return true;
    await ctx.sleep(ctx.timing.pollMs);
  }
  return !ctx.isAlive(pid);
}

/**
 * findDaemon for every command but --status, --stop and a start's poll (debt-paydown R16): a stopping daemon is
 * announced on stderr, with or without --verbose, and waited for; then the command goes on as if no daemon ran (a
 * command that starts one starts one). Past serverStopMs it fails, naming the log and the file.
 */
export async function findDaemonAfterStop(ctx: Ctx, options: FindOptions): Promise<SettledLookup> {
  const found = await findDaemon(ctx, options);
  if (found.kind !== 'stopping') return found;
  ctx.stderr(`⚠ the asha daemon (pid ${String(found.pid)}) is stopping; waiting for it to stop\n`);
  if (await stoppedWithin(ctx, found.pid)) return { kind: 'absent' };
  const paths = harnessPaths(ctx.env);
  ctx.stderr(
    `✗ the asha daemon (pid ${String(found.pid)}) was still stopping after ${String(ctx.timing.serverStopMs)} ms; see ${join(paths.logsDir, 'daemon.jsonl')}, ` +
      `and if no asha daemon runs for this home, remove ${paths.daemonFile}\n`,
  );
  return { kind: 'failed' };
}

/**
 * The running daemon, started first if none is; undefined once a failure has been reported. With the service installed
 * launchd starts it, and no command does (docs/plans/archive/persistent-macos.md R4); `asked` is `--start`'s, which may ask for
 * the administrator password a stopped service needs.
 */
export async function runningDaemon(ctx: Ctx, asked = false): Promise<FoundDaemon | undefined> {
  const found = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (found.kind === 'running') return found;
  if (found.kind === 'failed' || ctx.signal.aborted) return undefined;
  if (found.kind === 'legacy') throw new Error('findDaemon returned a legacy daemon without stopping');
  return (await serviceInstalled(ctx)) ? startService(ctx, asked) : startServer(ctx);
}

/** startServer's one poll: the daemon once running, 'retry' to poll again, or undefined once this has given up. */
async function pollForServer(ctx: Ctx, pid: number, paths: HarnessPaths): Promise<FoundDaemon | 'retry' | undefined> {
  const daemon = await findDaemon(ctx, { warnStale: true, stopping: false });
  if (daemon.kind === 'running') return daemon;
  if (daemon.kind === 'failed') return undefined;
  if (daemon.kind === 'legacy') throw new Error('findDaemon returned a legacy daemon without stopping');
  // A stopping daemon is not yet up (debt-paydown R16): polled on like an absent one.
  if (ctx.isAlive(pid)) return 'retry';
  // Another CLI may have won the race to start one; if so, use it.
  const other = await findDaemonAfterStop(ctx, { warnStale: true, stopping: false });
  if (other.kind === 'running') return other;
  if (other.kind === 'failed') return undefined;
  if (other.kind === 'legacy') throw new Error('findDaemon returned a legacy daemon without stopping');
  ctx.stderr(`✗ the daemon exited during startup; see ${paths.serverLog}\n`);
  return undefined;
}

/** Starts a background daemon and waits, bounded, for it to answer. */
async function startServer(ctx: Ctx): Promise<FoundDaemon | undefined> {
  // The repository's own modules, installed before the daemon starts (extension-modules R4 as amended; the owner's
  // direction of 2026-10-28: running asha is simple) — inside this command's output, not the boot's silent log.
  await ensureTreeModulesBeforeStart(ctx);
  const paths = harnessPaths(ctx.env);
  // This command's environment as it is: the daemon it spawns never stops for idleness (idle-shutdown R3 as amended
  // 2026-12-05).
  const pid = await ctx.spawnServer(paths, ctx.env);
  ctx.progress(`› started the asha daemon (pid ${String(pid)}); log: ${paths.serverLog}\n`);
  const deadline = ctx.now() + ctx.timing.serverStartMs;
  while (ctx.now() < deadline) {
    await ctx.sleep(ctx.timing.pollMs);
    if (ctx.signal.aborted) return undefined;
    const polled = await pollForServer(ctx, pid, paths);
    if (polled !== 'retry') return polled;
  }
  ctx.stderr(`✗ the daemon did not answer within ${String(ctx.timing.serverStartMs)} ms; see ${paths.serverLog}\n`);
  return undefined;
}

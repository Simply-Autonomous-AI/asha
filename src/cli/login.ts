// `asha --login`, `asha --logout` and `asha --cloud status` (Cloud Connect 1, docs/plans/archive/cloud-connect-binding.md; the
// web plan's R17–R19, R23, R44, R46, R52–R54 and its recovery table). `--login` binds this host to a SimplyAutonomous.AI
// account by the device flow: a new Ed25519 key pair, `bind/start` with the computer's own name (D-0011), the address
// and code shown — in the browser when there is one, else printed with a QR code — then `bind/poll` at the cloud's
// interval until the person has confirmed the code and approved the email. Each word is parsed here (`no-browser`,
// `cloud=`, the verbs), as the modules command parses its own, so later Cloud Connect projects add verbs here and
// never touch the shared command table again.
//
// Every effect is injected (LoginIo, and the CLI's context): the tests drive a fake cloud and a fake clock.

import { hostname } from 'node:os';

import { BindingCorrupt, type Binding, type BindingStore, type BoundHost } from '../daemon/cloud/binding.js';
import { AGREEMENT_NUMBER, agreementAccepted, storedAgreement } from '../daemon/cloud/agreement-number.js';
import {
  ChannelFiles,
  agreementText,
  effectiveMode,
  sayUserProblem,
  type ChannelSettings,
} from '../daemon/cloud/channel-settings.js';
import {
  DEFAULT_CLOUD,
  HostSigner,
  HttpsCloudClient,
  clockOffWords,
  cloudAddress,
  skewMinutes,
  type BindStarted,
  type PollAnswer,
  type CloudAnswer,
  type CloudClient,
  type CloudFailure,
} from '../daemon/cloud/client.js';
import {
  ArtifactFiles,
  FILES_AGREEMENT_NUMBER,
  filesAgreementText,
  type FilesAgreement,
} from '../daemon/cloud/artifacts-settings.js';
import { MS_PER_SECOND } from '../daemon/cloud/fields.js';
import { HARDWARE_NOTICE, HARDWARE_NOTICE_NUMBER, HostFactsFile, type HostFacts } from '../daemon/cloud/host-facts.js';
import { APPS_LOGIN_LINE, AppsFiles } from '../daemon/cloud/apps-settings.js';
import {
  ALL_OFF_LINE,
  NOT_BOUND_NO_TERMINAL_LINE,
  ALL_ON_COMMAND,
  allOff,
  allOn,
  allWords,
  type AllStep,
  type AllWords,
} from './cloud-all.js';
import { appLines, setApps } from './cloud-apps.js';
import {
  HARDWARE_INTERRUPTED_LINE,
  HARDWARE_LOGIN_NO_LINE,
  HARDWARE_LOGIN_QUESTION,
  HARDWARE_NOT_ASKED_LINE,
  hardwareLines,
  hardwareOn,
  hardwareWords,
  sayTurnedOn,
  setHardware,
} from './cloud-hardware.js';
import { bindingStore, hostPlatform } from '../daemon/cloud/index.js';
import { NO_LONGER_BOUND, describe } from '../daemon/cloud/scheduler.js';
import { relayTokenRequest, type RequestRelayToken } from '../daemon/cloud/relay-api.js';
import { RelayFileCorrupt, RelayFiles, type RelaySettings, type RelayStatus } from '../daemon/cloud/relay-settings.js';
import { newHostKey, type HostKey } from '../daemon/cloud/signature.js';
import { timerSchedule } from '../daemon/refusal-log/index.js';
import { SecretsInsideGitTree } from '../daemon/secrets/index.js';
import { LockHeld } from '../daemon/process/index.js';
import { EXIT } from '../shared/lines.js';
import { ensureHome, harnessPaths, insideGitTree } from '../shared/paths.js';
import { visible } from '../shared/visible.js';
import type { Ctx } from './commands.js';
import { artifactLines, artifactWords, setArtifacts } from './cloud-artifacts.js';
import { agreeToThumbnailer, thumbnailerLicence, type ThumbnailerLicence } from './thumbnailer-licence.js';
import { agreeWord, channelLines, channelWords, setChannels } from './cloud-channels.js';
import { renewText5, renewalOffer, renewalQuestion, type UsageIo } from './cloud-usage.js';
import {
  INFERENCE_USAGE,
  cloudInferenceIo,
  inferenceLines,
  setInference,
  type CloudInferenceIo,
} from './cloud-inference.js';
import { hostLines, statusHost, type StatusHost } from './cloud-host.js';
import { defaultUserOf, type DefaultUser } from './default-user.js';
import { readAnswer } from './interactive.js';
import { encodeQr, qrFits, renderQr } from './qr.js';

/** `--login` without a terminal, when a code or approval expired: run it again (R44), distinct from other failures. */
export const LOGIN_AGAIN_EXIT = 3;
/** A terminal's expired codes before `--login` gives up (R44). */
const MAX_EXPIRED = 3;
/** R53: the first retry when the cloud cannot be reached, doubling to 30 s; Enter is offered after 2 minutes. */
const REACH_FIRST_MS = 2_000;
const REACH_MAX_MS = 30_000;
const REACH_OFFER_MS = 120_000;
/**
 * The longest a binding can take: the code's 10 minutes, the confirm's 10, and three resends' 10 each, with room.
 * Past it the cloud has failed to say `expired`, and `--login` stops rather than wait forever (PRINCIPLES §11).
 */
const LOGIN_BOUND_MS = 3_600_000;
/**
 * The poll interval's bounds, in seconds: never faster than the contract's 5, never slower than a minute, whatever an
 * answer says. A `slow_down` only ever lengthens it.
 */
const POLL_MIN_S = 5;
const POLL_MAX_S = 60;
/**
 * How long a code's binding can outlive its `expiresIn`: confirming it moves the expiry to 10 minutes after the confirm,
 * and each of three resends to 10 minutes after the resend (the web plan's binding steps 4 and "Resending"). An attempt
 * stops polling past `expiresIn` plus these, as a code expired: polling only to `expiresIn` would cut short a code
 * the person has confirmed and is approving.
 */
const APPROVAL_WINDOWS_MS = 4 * 600_000;
/** How long the browser's opener may take to exit (as --portal's). */
const BROWSER_OPEN_MS = 10_000;
/** The server's name: at most 40 characters (R17, R36). */
const NAME_MAX = 40;
const NOT_FOUND = 404;
const UNAUTHORIZED = 401;

/**
 * Every character a server's name may not hold (R36: letters, digits, space, dot, underscore and hyphen), each made a
 * hyphen. Matches `"'"` in `"Alice's Mac"`; does not match `"lab-mac 2.local"`.
 * https://regex101.com/?regex=%5B%5EA-Za-z0-9%20._-%5D&testString=Alice%27s%20Mac
 */
const NAME_OUTSIDE = /[^A-Za-z0-9 ._-]/g;

/** The words in the recovery table, as the terminal shows them. */
export const LINES = {
  codeExpired: 'The code expired before it was confirmed.',
  approvalExpired: 'The approval email was not used in time.',
  limit: 'This account has reached its limit of 20 servers. Remove one on the website first.',
  unreachable: 'Cannot reach the SimplyAutonomous.AI cloud; trying again…',
  newCode: 'Press Enter for a new code.',
  again: 'Run asha --login again.',
  /** After the cloud bound the host but the binding could not be saved here: the server is listed with nothing on this machine. */
  notSaved:
    'The cloud has already bound this server, so it may now be listed on the SimplyAutonomous.AI website; it can be removed from its Settings in the console, at /console/servers. Run asha --login again to bind it.',
  /** The files text was agreed but the thumbnail container's notice was not (licence-agreement R11): the binding goes on without file storage. */
  filesStayOff:
    "File storage stays off until the thumbnail container's licences are agreed: asha --cloud artifacts on shows them and switches it on.",
} as const;

/** What `--login`, `--logout` and `--cloud` reach beyond the CLI's context: injected, so each is testable. */
export interface LoginIo {
  readonly client: CloudClient;
  readonly store: Pick<BindingStore, 'read' | 'readBinding' | 'save' | 'remove' | 'readStatus'>;
  readonly newKey: () => HostKey;
  /** The computer's own name (`os.hostname()`), made the server's name (D-0011). */
  readonly hostName: () => string;
  /** `darwin arm64`. */
  readonly platform: string;
  /** The secret store's refusal, checked before the flow starts rather than after the person has approved it. */
  readonly insideGitTree: (path: string) => Promise<boolean>;
  /**
   * The relay's switches and the daemon's last word on it (Cloud Connect 2's R21, R27, R49). Absent, `--cloud` knows
   * Cloud Connect 1's `status` only.
   */
  readonly relay?: Pick<RelayFiles, 'settings' | 'writeSettings' | 'status'>;
  /**
   * Cloud Connect 3's channels.json and the mint it asks before raising the mode (R1, R36). Absent, `--login` treats
   * `channels` as not offered and `--cloud` knows no `channels` verb.
   */
  readonly channels?: Pick<ChannelFiles, 'stored' | 'write' | 'report'>;
  readonly relayToken?: RequestRelayToken;
  /**
   * Cloud Connect 4's artifacts.json (the web plan cloud-connect-artifacts R3). Absent, `--login` treats `artifacts` as
   * not offered and `--cloud` knows no `artifacts` verb.
   */
  readonly artifacts?: Pick<ArtifactFiles, 'stored' | 'write'>;
  /**
   * The thumbnail container's notice (licence-agreement R11), agreed before file storage is switched on. Given with
   * `artifacts`: absent, `--cloud` knows no `artifacts` verb and `--login` offers no file storage.
   */
  readonly thumbnailer?: ThumbnailerLicence;
  /**
   * What `--cloud status` reads of this machine beyond its files: its memory now, and the models the running daemon's
   * agents use (the web plan cloud-connect-wake-telemetry R28, A16's Metrics clause). Absent, `--cloud status` prints
   * neither line. Asked only where the relay's lines are printed: bound, and the relay offered.
   */
  readonly host?: StatusHost;
  /**
   * Cloud Connect 6's switch at the machine (the web plan cloud-connect-inference R38, R41). Absent, `--cloud` knows no
   * `inference` verb and `--cloud status` prints no inference lines.
   */
  readonly inference?: CloudInferenceIo;
  /**
   * host-facts.json (docs/plans/archive/host-facts.md R8, R11): the texts this binding's owner was shown, by number,
   * written at each bind, by `--cloud hardware` and by the question `--login` asks a bound server that was never asked,
   * and removed at `--logout`. Absent, none of these happens and `--cloud` knows no `hardware` verb.
   */
  readonly hostFacts?: Pick<HostFactsFile, 'stored' | 'write' | 'recordNotice' | 'recordOffer' | 'remove'>;
  /**
   * An application's launch switch (docs/plans/archive/applications.md R64): `ASHA_HOME/cloud/apps.json`. Absent, `--cloud`
   * knows no `apps` verb, `--cloud status` prints no `apps` line and `--login` neither says nor stores it.
   */
  readonly apps?: Pick<AppsFiles, 'stored' | 'write'>;
}

/** The production effects. */
function productionIo(ctx: Ctx): LoginIo {
  const paths = harnessPaths(ctx.env);
  return {
    client: new HttpsCloudClient({ fetch: ctx.fetch, schedule: timerSchedule, now: ctx.now }),
    store: bindingStore(paths, ctx.createLogger(paths), ctx.pid, ctx.isAlive, insideGitTree),
    newKey: newHostKey,
    hostName: () => hostname(),
    platform: hostPlatform(),
    insideGitTree,
    relay: new RelayFiles(paths.cloudDir),
    channels: new ChannelFiles(paths.cloudDir),
    artifacts: new ArtifactFiles(paths.cloudDir),
    thumbnailer: thumbnailerLicence(ctx, paths),
    relayToken: relayTokenRequest({ fetch: ctx.fetch, schedule: timerSchedule }),
    host: statusHost(ctx),
    inference: cloudInferenceIo(ctx, paths),
    hostFacts: new HostFactsFile(paths.cloudDir),
    apps: new AppsFiles(paths.cloudDir),
  };
}

/**
 * Whether this binding's check-ins carry the machine's description: the notice stored for it. A file that cannot be
 * read is not a yes: nothing is sent while it is corrupt, and `asha --cloud status` says why.
 */
async function hardwareIsOn(io: LoginIo, hostId: string): Promise<boolean> {
  if (io.hostFacts === undefined) return true;
  try {
    return hardwareOn(await io.hostFacts.stored(hostId));
  } catch (error) {
    if (error instanceof RelayFileCorrupt) return false;
    throw error;
  }
}

/**
 * Which of the six features `asha --cloud all on` covers are off for this binding (cloud-connect-all R10), by the
 * names its last line uses. A settings file that cannot be read names nothing here: `asha --cloud status` says why.
 */
async function offFeatures(io: LoginIo, hostId: string): Promise<string[]> {
  if (io.relay === undefined) return [];
  try {
    const relay = await io.relay.settings(hostId);
    // The mode in force, not the stored one: a mode of on whose agreement does not count is off (R2).
    const stored = io.channels === undefined ? undefined : await io.channels.stored(hostId);
    const channels = io.channels === undefined || (stored !== undefined && effectiveMode(stored).mode === 'on');
    const files = io.artifacts === undefined || (await io.artifacts.stored(hostId))?.on === true;
    const apps = io.apps === undefined || (await io.apps.stored(hostId))?.on === true;
    const each: readonly (readonly [string, boolean])[] = [
      ['live', relay.live],
      ['telemetry', relay.telemetry],
      ['channels', channels],
      ['file storage', files],
      ['apps', apps],
      ['hardware', await hardwareIsOn(io, hostId)],
    ];
    return each.filter(([, on]) => !on).map(([name]) => name);
  } catch (error) {
    if (error instanceof RelayFileCorrupt) return [];
    throw error;
  }
}

/** The computer's name made a server name (D-0011): each character outside R36's set a hyphen, cut to 40. */
export function serverName(computer: string): string {
  return computer.replace(NAME_OUTSIDE, '-').slice(0, NAME_MAX);
}

/**
 * Whether `--login` may open a browser (R18): on a Mac (`open`, as `--portal` uses), and not in an SSH session.
 * Elsewhere it prints the address with a QR code: no other opener is assumed.
 */
export function canOpenBrowser(env: NodeJS.ProcessEnv, platform: string): boolean {
  const ssh = ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'].some((name) => (env[name] ?? '') !== '');
  return platform.startsWith('darwin') && !ssh;
}

export function loginCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  return login(ctx, args, productionIo(ctx));
}

export function logoutCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  return logout(ctx, args, productionIo(ctx));
}

export function cloudCommand(ctx: Ctx, args: readonly string[]): Promise<number> {
  return cloud(ctx, args, productionIo(ctx));
}

const INTERRUPTED = Symbol('interrupted');
type Interrupted = typeof INTERRUPTED;

/** What one code's attempt came to: `usage` when the agreement was shown off a terminal without `agree` (R1). */
type Attempt = 'bound' | 'expired' | 'failed' | 'usage' | Interrupted;

/** The exit code of an attempt that ends the run. */
const ATTEMPT_EXITS = {
  bound: EXIT.ok,
  failed: EXIT.failed,
  usage: EXIT.usage,
  interrupted: EXIT.interrupted,
} as const;

/** `--login`'s words, parsed. */
interface LoginWords {
  readonly cloud: string;
  readonly noBrowser: boolean;
  readonly agree: boolean;
  /**
   * `agree=<user name>`'s name (the security review of 2026-11-30, M1): without a terminal, channels open only where it
   * is the bound account's. Undefined for the bare word, or none.
   */
  readonly account: string | undefined;
  /** `user=<id>`, or undefined for the login name. */
  readonly user: string | undefined;
}

/** `--login`'s words: `no-browser`, `agree` or `agree=<user name>`, `user=<id>` and `cloud=<address>`, each at most once. */
function loginWords(ctx: Ctx, args: readonly string[]): LoginWords | undefined {
  let cloud: string | undefined;
  let user: string | undefined;
  let noBrowser = false;
  let agree = false;
  let account: string | undefined;
  for (const arg of args) {
    const word = agreeWord(arg);
    if (arg === 'no-browser' && !noBrowser) noBrowser = true;
    else if (word !== undefined && !agree) {
      agree = true;
      account = word.account;
    } else if (arg.startsWith('cloud=') && cloud === undefined) cloud = arg.slice('cloud='.length);
    else if (arg.startsWith('user=') && user === undefined) user = arg.slice('user='.length);
    else {
      ctx.stderr(
        `--login takes only no-browser, agree or agree=<user name>, user=<id> and cloud=<address>, each once: ${JSON.stringify(arg)}\n`,
      );
      return undefined;
    }
  }
  const address = cloudAddress(cloud ?? DEFAULT_CLOUD);
  if ('problem' in address) {
    ctx.stderr(`✗ cloud=: ${address.problem}\n`);
    return undefined;
  }
  const problem = user === undefined ? undefined : sayUserProblem(user);
  if (problem !== undefined) {
    ctx.stderr(`✗ user=: ${problem}\n`);
    return undefined;
  }
  return { cloud: address.origin, noBrowser, agree, account, user };
}

/**
 * Cloud Connect 2's telemetry lines (the web plan's Telemetry, R27), printed before the code where `relay` is true; its
 * second line names CPU use and GPU use since 2026-12-02 (docs/plans/archive/host-facts.md R10), with text 3; text 4 (since
 * 2026-12-16) leaves them as they were. Text 5 (FM-E02-S01-T02, docs/plans/server.md#fleet-readings, R13) says the
 * words of the owner's answer (a) to D-0008, 2026-12-20, "Telemetry lines shown under text 5", word for word.
 */
export const TELEMETRY_LINES = [
  'This server measures its load every 15 seconds while it runs and keeps the last 15 minutes in memory only.',
  "While this server's page is open, the account you bind can see it, starting with the minutes it holds:",
  'CPU use, GPU use, memory, free disk, the number of running agents and the ids of the loaded models.',
  'While memory is low, you alone also see the short names of the programs using the most memory.',
  'It travels encrypted between your browser and your server and is stored nowhere.',
  'Turn it off at any time on this machine:  asha --cloud telemetry off',
].join('\n');

/** What the renewal reaches, where this harness stores each of its files; undefined where one is not stored. */
function usageIoOf(io: LoginIo): UsageIo | undefined {
  const { store, channels, relay, hostFacts } = io;
  return channels === undefined || relay === undefined || hostFacts === undefined
    ? undefined
    : { store, channels, hostFacts, relay, telemetryLines: TELEMETRY_LINES };
}

/** `asha --login` (R17, R18, R44, R53, R54; Cloud Connect 2's R27; Cloud Connect 3's R1). */
export async function login(ctx: Ctx, args: readonly string[], io: LoginIo): Promise<number> {
  const words = loginWords(ctx, args);
  if (words === undefined) return EXIT.usage;
  // Resolved before anything is shown or bound; a login name's refusal is said only where channels are offered (R1).
  const user: DefaultUser =
    words.user === undefined ? defaultUserOf(ctx.loginName, (id) => sayUserProblem(id, true)) : { user: words.user };
  return new LoginRun(ctx, io, words, user).run();
}

/** Where the binding left the channels (R1): read and write, or neither. */
const CHANNELS_LAST = {
  on: (account: string) => `${account}'s browser can now read and write this server's channels.`,
  off: (account: string) =>
    `${account}'s browser cannot read or write this server's channels: asha --cloud channels on opens them.`,
} as const;

/** Why channels stay off after a binding without a terminal (the security review of 2026-11-30, M1). */
function channelsStayOff(account: string | undefined): string {
  return account === undefined
    ? 'Channels stay off: without a terminal they open only with agree=<user name>, naming the account just bound.'
    : `Channels stay off: agree=${visible(account)} does not name the account just bound.`;
}

/** A yes to the last question (cloud-connect-all R6): an empty line, `y` or `yes`, in any case, spaces around it aside. */
const YES: ReadonlySet<string> = new Set(['', 'y', 'yes']);

/** One `--login`: its interrupt, its waits and its attempts. */
class LoginRun {
  /** Settles at the first Ctrl-C: armed by `run`, before anything waits on it. */
  private interrupted: Promise<Interrupted> = new Promise<never>(() => undefined);
  private readonly stop = new AbortController();
  private readonly paths;
  /** What the last `bind/start` offered (Cloud Connect 2's R27): the relay, and project 3's channels agreement. */
  private offered: Pick<BindStarted, 'relay' | 'channels'> = {};
  /** The agreement once given in this run (R1): a code that expires does not ask for it again. */
  private agreement: NonNullable<ChannelSettings['agreement']> | undefined;
  /** Cloud Connect 4's files agreement once answered in this run: given, declined (null), or not offered. */
  private files: FilesAgreement | null | undefined;
  private readonly cloud: string;
  private readonly noBrowser: boolean;
  private readonly agree: boolean;
  private readonly account: string | undefined;

  constructor(
    private readonly ctx: Ctx,
    private readonly io: LoginIo,
    words: LoginWords,
    /** The user `say` posts as (R1), or why the login name cannot be. */
    private readonly user: DefaultUser,
  ) {
    this.paths = harnessPaths(ctx.env);
    this.cloud = words.cloud;
    this.noBrowser = words.noBrowser;
    this.agree = words.agree;
    this.account = words.account;
  }

  private armInterrupt(): void {
    this.interrupted = this.ctx.interrupt().then(() => {
      this.stop.abort();
      return INTERRUPTED;
    });
  }

  /** `promise`, or INTERRUPTED at the first Ctrl-C. */
  private wait<T>(promise: Promise<T>): Promise<T | Interrupted> {
    return Promise.race([promise, this.interrupted]);
  }

  private out(line: string): void {
    this.ctx.stdout(`${line}\n`);
  }

  /** Enter pressed, the input ended, or Ctrl-C. */
  private async enter(): Promise<'enter' | 'ended' | Interrupted> {
    const line = await this.wait(readAnswer(this.ctx.input, this.stop.signal));
    if (line === INTERRUPTED || this.stop.signal.aborted) return INTERRUPTED;
    return line === undefined ? 'ended' : 'enter';
  }

  /** The line typed, undefined at the input's end, or Ctrl-C. */
  private async answer(): Promise<string | undefined | Interrupted> {
    const line = await this.wait(readAnswer(this.ctx.input, this.stop.signal));
    return line === INTERRUPTED || this.stop.signal.aborted ? INTERRUPTED : line;
  }

  async run(): Promise<number> {
    this.armInterrupt();
    const refused = await this.prepare();
    if (refused !== undefined) return refused;
    const name = serverName(this.io.hostName());
    if (name === '') throw new Error("this computer's name is empty: the server cannot be named after it");
    this.out(`This server is named ${name}, after this computer; you can rename it on the website.`);
    // host-facts R7: said on every login, before the cloud is asked for a code and so before anything else is sent.
    this.out(HARDWARE_NOTICE);
    // Applications R64: said with the other notices, so the switch it names may be stored on for the binding made.
    if (this.io.apps !== undefined) this.out(APPS_LOGIN_LINE);
    return this.attempts(this.io.newKey(), name);
  }

  /** The home checked and made; a binding already here ends the run (`alreadyBound`): an exit code ends the run. */
  private async prepare(): Promise<number | undefined> {
    if (await this.io.insideGitTree(this.paths.home)) {
      this.ctx.stderr(`✗ ${new SecretsInsideGitTree(this.paths.home).message}\n`);
      return EXIT.failed;
    }
    await ensureHome(this.paths);
    let existing: BoundHost | undefined;
    try {
      existing = await this.io.store.read();
    } catch (error) {
      if (!(error instanceof BindingCorrupt)) throw error;
      this.ctx.stderr(`✗ ${visible(error.message)}\n`);
      return EXIT.failed;
    }
    return existing === undefined ? undefined : this.alreadyBound(existing);
  }

  /** One code after another, while each expires and a terminal asks for a new one (R44). */
  private async attempts(key: HostKey, name: string): Promise<number> {
    let expired = 0;
    for (;;) {
      const attempt = await this.attempt(key, name);
      if (attempt !== 'expired') return ATTEMPT_EXITS[attempt === INTERRUPTED ? 'interrupted' : attempt];
      expired += 1;
      if (!this.ctx.input.isTerminal) {
        this.out(LINES.again);
        return LOGIN_AGAIN_EXIT;
      }
      if (expired >= MAX_EXPIRED) {
        this.ctx.stderr(`✗ ${String(MAX_EXPIRED)} codes expired. ${LINES.again}\n`);
        return EXIT.failed;
      }
      this.out(LINES.newCode);
      const pressed = await this.enter();
      if (pressed === INTERRUPTED) return EXIT.interrupted;
      if (pressed === 'ended') return EXIT.failed;
    }
  }

  /**
   * R54 as the owner amended it on 2026-12-01: a bound host is already logged in, a plain success that names its account
   * and asks nothing; binding another account is `asha --logout`, then `asha --login`.
   */
  private async alreadyBound(existing: BoundHost): Promise<number> {
    this.out(
      `✓ already bound to ${visible(existing.binding.userName)}. To bind another account: asha --logout, then asha --login.`,
    );
    // FM-E01-S01-T02: a server bound before the hardware notice existed is asked once; an answer is honoured after.
    const asked = await this.askHardware(existing.binding.hostId);
    if (asked !== undefined) return asked;
    // FM-E02-S01-T02, D-0008 (a): a server held at text 3 or 4 is offered text 5 once, at a terminal.
    const offered = await this.offerText5(existing.binding.hostId);
    if (offered !== undefined) return offered;
    // cloud-connect-all R10: the features that are off, and the one command that turns them on.
    const off = await offFeatures(this.io, existing.binding.hostId);
    if (off.length > 0) this.out(`Off for this server: ${off.join(', ')}. To turn them all on: ${ALL_ON_COMMAND}`);
    return EXIT.ok;
  }

  /**
   * FM-E01-S01-T02: where `host-facts.json` holds no record for this binding (it was bound before the hardware notice
   * existed, or never answered), the notice and one question at a terminal: a yes records the notice, a no records
   * `null`, so a later login asks nothing and lists hardware as off. Without a terminal, at the input's end or at Ctrl-C
   * nothing is asked of the file, or written to it, and the command that turns it on is said. A record of either kind is
   * honoured silently. Undefined to go on, else the exit code that ends the login.
   */
  private async askHardware(hostId: string): Promise<number | undefined> {
    const { hostFacts, store } = this.io;
    if (hostFacts === undefined) return undefined;
    let stored: HostFacts | undefined;
    try {
      stored = await hostFacts.stored(hostId);
    } catch (error) {
      if (!(error instanceof RelayFileCorrupt)) throw error;
      this.ctx.stderr(`⚠ ${visible(error.message)}\n`);
      return undefined;
    }
    if (stored !== undefined) return undefined;
    if (!this.ctx.input.isTerminal) {
      this.out(HARDWARE_NOT_ASKED_LINE);
      return undefined;
    }
    this.out(HARDWARE_NOTICE);
    this.out(HARDWARE_LOGIN_QUESTION);
    const line = await this.answer();
    if (line === INTERRUPTED) {
      this.ctx.stdout(HARDWARE_INTERRUPTED_LINE);
      return EXIT.interrupted;
    }
    if (line === undefined) {
      this.out(HARDWARE_NOT_ASKED_LINE);
      return undefined;
    }
    const yes = YES.has(line.trim().toLowerCase());
    await hostFacts.recordNotice(hostId, yes);
    if (yes) await sayTurnedOn(this.ctx, store, hostId);
    else this.out(HARDWARE_LOGIN_NO_LINE);
    return undefined;
  }

  /**
   * FM-E02-S01-T02, R12, D-0008 (a): where this binding's governing text is 3 or 4 and telemetry is on, at a terminal,
   * asks once per binding `Your approval is for text <n>. Show text 5 now? [Y/n]` and records the answer (`offered` in
   * host-facts.json) whatever it was; an empty line, `y` or `yes` goes on as `asha --cloud telemetry on` does, and any
   * other line renews nothing. Ctrl-C, the input's end and no terminal record nothing, so the offer stays. Undefined to go on, else the exit code that ends the login (Ctrl-C).
   */
  private async offerText5(hostId: string): Promise<number | undefined> {
    const usage = usageIoOf(this.io);
    if (usage === undefined || !this.ctx.input.isTerminal) return undefined;
    const held = await renewalOffer(this.ctx, usage, hostId);
    if (held === undefined) return undefined;
    this.out(renewalQuestion(held));
    const line = await this.answer();
    if (line === INTERRUPTED) return EXIT.interrupted;
    if (line === undefined) return undefined;
    // D-0008 (a): any line answers, so no later login asks; Ctrl-C and the input's end are not answers.
    await usage.hostFacts.recordOffer(hostId, AGREEMENT_NUMBER);
    if (!YES.has(line.trim().toLowerCase())) return undefined;
    const done = await renewText5(this.ctx, usage, { agree: false });
    return done === EXIT.interrupted ? done : undefined;
  }

  /** One code: start, show, poll until bound, expired or refused. */
  private async attempt(key: HostKey, name: string): Promise<Attempt> {
    const request = { publicKey: key.publicKey, name, platform: this.io.platform, version: this.ctx.version };
    const started = await this.reach(() => this.io.client.bindStart(this.cloud, request));
    if (started === INTERRUPTED || started === 'gave_up') return started === INTERRUPTED ? started : 'failed';
    if (started.kind !== 'ok') return this.startRefused(started, name);
    // R1: channels without the relay are no channels; nor where this harness cannot store them.
    const channels = started.value.relay === true && started.value.channels === true && this.io.channels !== undefined;
    this.offered = {
      ...(started.value.relay ? { relay: true } : {}),
      ...(channels ? { channels: true } : {}),
    };
    if (channels) {
      const agreed = await this.agreeToChannels();
      if (agreed !== 'agreed') return agreed;
      // Cloud Connect 4's R3: the files text after project 3's, only where `bind/start` offers it.
      if (
        started.value.artifacts === true &&
        this.io.artifacts !== undefined &&
        this.io.thumbnailer !== undefined &&
        (await this.agreeToFiles(this.io.thumbnailer)) === INTERRUPTED
      )
        return INTERRUPTED;
    }
    await this.show(started.value);
    return this.poll(key, started.value);
  }

  /**
   * R1: the agreement's text, after `bind/start` and before the code; Enter at a terminal, or the word `agree` (or
   * `agree=<user name>`), goes on. Ctrl-C, a closed terminal, or no terminal and neither, end the attempt with nothing
   * bound; the last says the command that binds without a terminal (cloud-connect-all R9). Neither word answers the
   * question naming the bound account (`askChannels`).
   */
  private async agreeToChannels(): Promise<'agreed' | 'failed' | 'usage' | Interrupted> {
    if (this.agreement !== undefined) return 'agreed';
    if ('refusal' in this.user) {
      this.ctx.stderr(`✗ ${this.user.refusal}\n`);
      return 'failed';
    }
    if (this.user.note !== undefined) this.ctx.stderr(`› ${this.user.note}\n`);
    this.out(agreementText(this.user.user));
    const at = (): string => new Date(this.ctx.now()).toISOString();
    if (this.agree) {
      this.agreement = { number: storedAgreement(AGREEMENT_NUMBER), at: at(), how: 'flag' };
      return 'agreed';
    }
    // cloud-connect-all R9: nothing is agreed to silently, so nothing is bound; the line names the word that agrees.
    if (!this.ctx.input.isTerminal) {
      this.ctx.stderr(`${NOT_BOUND_NO_TERMINAL_LINE}\n`);
      return 'usage';
    }
    const pressed = await this.enter();
    if (pressed !== 'enter') return pressed === INTERRUPTED ? INTERRUPTED : 'failed';
    this.agreement = { number: storedAgreement(AGREEMENT_NUMBER), at: at(), how: 'terminal' };
    return 'agreed';
  }

  /**
   * Cloud Connect 4's R3: the files text; Enter at a terminal, or the word `agree`, gives the agreement; `no`, a closed
   * terminal, or no terminal and no `agree`, declines it, and the binding goes on without file storage.
   */
  private async agreeToFiles(licence: ThumbnailerLicence): Promise<'answered' | Interrupted> {
    if (this.files !== undefined) return 'answered';
    this.out(filesAgreementText());
    const at = (): string => new Date(this.ctx.now()).toISOString();
    if (this.agree) {
      this.files = { number: FILES_AGREEMENT_NUMBER, at: at(), how: 'flag' };
    } else if (!this.ctx.input.isTerminal) {
      this.files = null;
      return 'answered';
    } else {
      const line = await this.wait(readAnswer(this.ctx.input, this.stop.signal));
      if (line === INTERRUPTED || this.stop.signal.aborted) return INTERRUPTED;
      this.files = line?.trim() === '' ? { number: FILES_AGREEMENT_NUMBER, at: at(), how: 'terminal' } : null;
    }
    return this.files === null ? 'answered' : this.agreeToThumbnailer(licence);
  }

  /**
   * R11: file storage is on only once the thumbnail container's notice is agreed — shown on stderr, `yes` at a terminal,
   * `--accept-all-licenses` without one. Not agreed, the binding goes on with it off, and says how to switch it on.
   */
  private async agreeToThumbnailer(licence: ThumbnailerLicence): Promise<'answered' | Interrupted> {
    const refused = await agreeToThumbnailer(this.ctx, licence, async (question) => {
      this.ctx.stderr(question);
      const line = await this.wait(readAnswer(this.ctx.input, this.stop.signal));
      if (line === INTERRUPTED || this.stop.signal.aborted) return undefined;
      return line === 'yes';
    });
    if (refused === undefined) return 'answered';
    if (refused === EXIT.interrupted) return INTERRUPTED;
    this.files = null;
    this.out(LINES.filesStayOff);
    return 'answered';
  }

  private startRefused(failure: Exclude<CloudAnswer<BindStarted>, { kind: 'ok' }>, name: string): Attempt {
    if (failure.kind === 'refused' && failure.code === 'invalid_name')
      this.ctx.stderr(`✗ the cloud refused the server's name ${JSON.stringify(name)}\n`);
    else if (failure.kind === 'unexpected' && failure.status === NOT_FOUND)
      this.ctx.stderr(
        `✗ ${this.cloud} does not offer Cloud Connect yet (it answered 404 to /hosts/bind/start); name another with cloud=<address>\n`,
      );
    else this.ctx.stderr(`✗ ${visible(describe(failure))}\n`);
    return 'failed';
  }

  /** R18: the address and code always; the browser when it can open one, else a QR code of the address. */
  private async show(started: BindStarted): Promise<void> {
    // Project 3's agreement text carries these lines as its `see` row where it is shown (R27).
    if (this.offered.relay === true && this.offered.channels !== true) this.out(TELEMETRY_LINES);
    this.out(`To bind this server, open ${visible(started.verificationUri)} and enter the code ${started.userCode}`);
    const opened = !this.noBrowser && canOpenBrowser(this.ctx.env, this.io.platform) && (await this.open(started));
    if (opened) this.out('It is open in your browser.');
    else if (qrFits(started.verificationUri))
      this.out(`Or scan this with your phone:\n${renderQr(encodeQr(started.verificationUri))}`);
    this.out('Then approve the binding from the email SimplyAutonomous.AI sends you. Waiting…');
  }

  /** Opens the address with `open`, within 10 s; false when it fails, and the address is shown as a QR code instead. */
  private async open(started: BindStarted): Promise<boolean> {
    try {
      const opener = this.ctx.portal.open(started.verificationUri);
      let cancel: (() => void) | undefined;
      const timedOut = new Promise<'timeout'>((resolve) => {
        cancel = timerSchedule(() => {
          resolve('timeout');
        }, BROWSER_OPEN_MS);
      });
      const exited = await Promise.race([opener.exited, timedOut]);
      cancel?.();
      if (exited === 'timeout') opener.kill();
      return exited === 0;
    } catch (error) {
      this.ctx.progress(
        `› the browser could not be opened: ${visible(error instanceof Error ? error.message : String(error))}\n`,
      );
      return false;
    }
  }

  /**
   * Polls at the cloud's interval, held to 5–60 s and lengthened by slow_down, until an answer ends the attempt (R8's
   * answers, R52), the code's time and its approval's windows pass (an expired code), or an hour passes (a failure).
   */
  private async poll(key: HostKey, started: BindStarted): Promise<Attempt> {
    const signer = new HostSigner(key.privateKey, this.ctx.now);
    let interval = pollInterval(started.interval);
    const begun = this.ctx.now();
    const bound = begun + LOGIN_BOUND_MS;
    const expires = begun + started.expiresIn * MS_PER_SECOND + APPROVAL_WINDOWS_MS;
    for (;;) {
      if (this.ctx.now() >= bound) {
        this.ctx.stderr(`✗ the cloud did not finish the binding within an hour. ${LINES.again}\n`);
        return 'failed';
      }
      if (this.ctx.now() >= expires) {
        this.out(LINES.codeExpired);
        return 'expired';
      }
      if ((await this.wait(this.ctx.sleep(interval * MS_PER_SECOND))) === INTERRUPTED) return INTERRUPTED;
      const answer = await this.reach(() => this.io.client.bindPoll(this.cloud, signer, started.deviceCode));
      const next = await this.polled(key, signer, answer, interval);
      if (typeof next !== 'number') return next;
      interval = next;
    }
  }

  /**
   * One poll's answer: the interval to poll at next, in seconds, or what ended the attempt. A clock_skew is corrected
   * and said; slow_down gives the new interval.
   */
  private async polled(
    key: HostKey,
    signer: HostSigner,
    answer: CloudAnswer<PollAnswer> | 'gave_up' | Interrupted,
    interval: number,
  ): Promise<number | Attempt> {
    if (answer === INTERRUPTED) return answer;
    if (answer === 'gave_up') return 'failed';
    if (answer.kind === 'clock_skew') {
      signer.correct(answer.serverTime);
      this.out(clockLine(signer.offsetMs));
      return interval;
    }
    if (answer.kind !== 'ok') {
      this.ctx.stderr(`✗ ${visible(failureLine(answer))}\n`);
      return 'failed';
    }
    const value = answer.value;
    if (value.status === 'pending') return interval;
    if (value.status === 'slow_down') return pollInterval(Math.max(interval, value.interval));
    if (value.status === 'expired') {
      this.out(value.reason === 'code' ? LINES.codeExpired : LINES.approvalExpired);
      return 'expired';
    }
    if (value.status !== 'refused') return this.bound(key, value);
    if (value.reason === 'limit') {
      this.out(LINES.limit);
      return 'expired';
    }
    this.ctx.stderr('✗ Cloud Connect is not available for this account yet\n');
    return 'failed';
  }

  private async bound(
    key: HostKey,
    value: { readonly hostId: string; readonly token: string; readonly expiresAt: string; readonly userName: string },
  ): Promise<Attempt> {
    const binding: Binding = {
      cloud: this.cloud,
      hostId: value.hostId,
      name: serverName(this.io.hostName()),
      userName: value.userName,
      tokenExpiresAt: value.expiresAt,
      boundAt: new Date(this.ctx.now()).toISOString(),
    };
    try {
      await this.io.store.save(binding, key.privateKey, value.token);
    } catch (error) {
      // Whatever failed, the cloud lists a server this machine holds no binding for: said before anything else.
      const expected = error instanceof SecretsInsideGitTree || error instanceof LockHeld;
      if (expected) this.ctx.stderr(`✗ ${visible(error.message)}\n`);
      this.ctx.stderr(`${LINES.notSaved}\n`);
      if (!expected) throw error;
      return 'failed';
    }
    if (await this.ctx.pathExists(this.paths.daemonFile))
      this.out('The daemon running now checks in from its next start (asha --stop, then asha --start).');
    if (this.offered.relay !== true) {
      this.out(`Bound to ${visible(value.userName)}.`);
      await this.storeTelemetry(value.hostId, false);
      return 'bound';
    }
    if (this.offered.channels === true) return this.askChannels(value.hostId, value.userName);
    return this.askTelemetry(value.hostId, value.userName);
  }

  /**
   * cloud-connect-all R6 to R9, over R1: at a terminal, `agree` or not, the question naming the bound account, yes by
   * default; an empty line, `y` or `yes` turns on the channels, telemetry, apps and, where its text and licences were
   * agreed before the code, file storage; any other line, Ctrl-C or a closed terminal leaves them off. Without a
   * terminal only `agree=<user name>` naming the bound account turns them on; the bare word, or another name, leaves
   * them off and says why (the security review of 2026-11-30, M1: a person talked into `asha --login agree` and
   * reading out the code must never open them to whoever entered it). The question records no agreement: each text was accepted by its own step, before the code, and is
   * stored as given whatever the answer.
   */
  private async askChannels(hostId: string, userName: string): Promise<Attempt> {
    const { agreement, user } = this;
    if (agreement === undefined || 'refusal' in user || this.io.channels === undefined)
      throw new Error('channels were offered, but the agreement was not given before the code');
    const on = await this.allOn(userName);
    await this.io.channels.write({ hostId, mode: on ? 'on' : 'off', agreement, user: user.user });
    if (this.files !== undefined && this.io.artifacts !== undefined)
      await this.io.artifacts.write({ hostId, on: on && this.files !== null, agreement: this.files });
    await this.storeTelemetry(hostId, on, on);
    this.out(`${CHANNELS_LAST[on ? 'on' : 'off'](visible(userName))} asha --logout undoes the binding.`);
    if (!on) this.out(ALL_OFF_LINE);
    return 'bound';
  }

  /** The answer to "turn on all Cloud Connect features?" (R6, R9), the bound account named first. */
  private async allOn(userName: string): Promise<boolean> {
    if (!this.ctx.input.isTerminal) {
      this.out(`Bound to ${visible(userName)}.`);
      const named = this.account === userName;
      if (!named) this.out(channelsStayOff(this.account));
      return named;
    }
    this.out(`Bound to ${visible(userName)}. If this is your own account: turn on all Cloud Connect features? [Y/n]`);
    const line = await this.answer();
    return typeof line === 'string' && YES.has(line.trim().toLowerCase());
  }

  /**
   * R27: telemetry on only after the Enter of the question that names the bound account, at a terminal, or with the
   * word `agree` without one; Ctrl-C, a closed terminal or neither keep the binding with it off.
   */
  private async askTelemetry(hostId: string, userName: string): Promise<Attempt> {
    if (!this.ctx.input.isTerminal) {
      this.out(`Bound to ${visible(userName)}.`);
      // An agree=<user name> naming another account opens nothing (the security review of 2026-11-30, M1).
      await this.storeTelemetry(hostId, this.agree && (this.account === undefined || this.account === userName));
      return 'bound';
    }
    this.out(
      `Bound to ${visible(userName)}. If this is your own account, press Enter to let its browser see this server's load; Ctrl-C leaves it off.`,
    );
    const pressed = await this.enter();
    await this.storeTelemetry(hostId, pressed === 'enter');
    return 'bound';
  }

  /** The binding's switches (Cloud Connect 2): live on, as binding is its opt-in (D-0020 (a)), and telemetry as R27 says. */
  private async storeTelemetry(hostId: string, telemetry: boolean, apps = true): Promise<void> {
    // host-facts R8, R11: this login printed the hardware notice (R7), so its number is stored with the binding; the
    // usage figures' text is agreed exactly when telemetry is turned on here.
    await this.io.hostFacts?.write({
      hostId,
      notice: HARDWARE_NOTICE_NUMBER,
      usageText: telemetry ? storedAgreement(AGREEMENT_NUMBER) : null,
    });
    // Applications R64: this login printed the launch switch's line, so the binding it made starts with it on; where
    // the last question was asked, only with a yes (cloud-connect-all R8).
    await this.io.apps?.write({ hostId, on: apps });
    if (this.io.relay === undefined) return;
    // CC5's R13: binding never turns sharing on; a binding starts with it off.
    await this.io.relay.writeSettings({ hostId, live: true, telemetry, sharing: false });
    if (this.offered.relay === true) this.out(`Telemetry is ${telemetry ? 'on' : 'off'} for this server.`);
  }

  /** After 2 minutes unanswered: Enter keeps trying at a terminal; off one, or at the input's end, it gives up. */
  private async keepTrying(failure: CloudFailure): Promise<'again' | 'gave_up' | Interrupted> {
    if (!this.ctx.input.isTerminal) {
      this.ctx.stderr(`✗ ${visible(describe(failure))}, for 2 minutes. ${LINES.again}\n`);
      return 'gave_up';
    }
    this.out('Still no answer. Press Enter to keep trying, or Ctrl-C to stop.');
    const pressed = await this.enter();
    if (pressed === INTERRUPTED) return INTERRUPTED;
    return pressed === 'ended' ? 'gave_up' : 'again';
  }

  /**
   * R53: the call, tried again while the cloud cannot be reached or cannot answer now, at delays doubling from 2 to
   * 30 s; after 2 minutes, Enter keeps trying (at a terminal) or the command gives up saying why.
   */
  private async reach<T>(call: () => Promise<CloudAnswer<T>>): Promise<CloudAnswer<T> | 'gave_up' | Interrupted> {
    let delay = REACH_FIRST_MS;
    let since = this.ctx.now();
    let said = false;
    for (;;) {
      const answer = await this.wait(call());
      if (answer === INTERRUPTED) return answer;
      if (answer.kind !== 'unreachable' && answer.kind !== 'unavailable') return answer;
      if (!said) this.out(LINES.unreachable);
      said = true;
      this.ctx.progress(`› ${visible(describe(answer))}\n`);
      if (this.ctx.now() - since >= REACH_OFFER_MS) {
        const kept = await this.keepTrying(answer);
        if (kept !== 'again') return kept;
        delay = REACH_FIRST_MS;
        since = this.ctx.now();
        said = false;
        continue;
      }
      if ((await this.wait(this.ctx.sleep(delay))) === INTERRUPTED) return INTERRUPTED;
      delay = Math.min(delay * 2, REACH_MAX_MS);
    }
  }
}

/** An interval the cloud gave, in seconds, held to 5–60 s. */
function pollInterval(seconds: number): number {
  return Math.min(Math.max(seconds, POLL_MIN_S), POLL_MAX_S);
}

/** R52's line: how far off this machine's clock is. */
function clockLine(offsetMs: number): string {
  return `${clockOffWords(skewMinutes(offsetMs))}.`;
}

/**
 * A failure in a line (no final full stop): R52's words for a `clock_skew` answer whose time is more than a day from
 * this machine's, which is not learnt (the client's `clockMinutes`), else `describe`'s.
 */
function failureLine(failure: CloudFailure): string {
  return failure.kind === 'unexpected' && failure.clockMinutes !== undefined
    ? clockOffWords(failure.clockMinutes)
    : describe(failure);
}

/**
 * R23: `POST /hosts/unbind` when the cloud answers (a clock_skew once corrected), then the local key, token and binding
 * removed whatever it answered, or if asking it threw; each said. EXIT.ok, or EXIT.failed when the removal could not
 * finish.
 */
async function unbindAndRemove(ctx: Ctx, io: LoginIo, host: BoundHost): Promise<number> {
  let code: number;
  try {
    const signer = new HostSigner(host.key.privateKey, ctx.now);
    let answer = await io.client.unbind(host.binding.cloud, signer, host.token);
    if (answer.kind === 'clock_skew') {
      signer.correct(answer.serverTime);
      answer = await io.client.unbind(host.binding.cloud, signer, host.token);
    }
    ctx.stdout(`${visible(unbindLine(answer))}\n`);
  } finally {
    code = await removeLocal(ctx, io, "Removed this server's key, token and binding from this machine.");
  }
  return code;
}

/**
 * The local key, token and binding removed, and `done` said; a lock another process still holds after the store's wait
 * leaves the unbind unfinished, said as such (EXIT.failed).
 */
async function removeLocal(ctx: Ctx, io: LoginIo, done: string): Promise<number> {
  try {
    await io.store.remove();
    await io.hostFacts?.remove();
  } catch (error) {
    if (!(error instanceof LockHeld)) throw error;
    ctx.stderr(
      `✗ the unbind is not finished: ${visible(error.message)}, so the key and token may still be on this machine. Run asha --logout again.\n`,
    );
    return EXIT.failed;
  }
  ctx.stdout(`${done}\n`);
  return EXIT.ok;
}

function unbindLine(answer: CloudAnswer<null>): string {
  if (answer.kind === 'ok') return 'Unbound: the SimplyAutonomous.AI cloud has removed this server.';
  if (gone(answer)) return 'The SimplyAutonomous.AI cloud had already removed this server.';
  return `${failureLine(answer)}. The server stays listed on the website until you remove it there, or until the cloud removes it after 30 days without a check-in.`;
}

/** The cloud no longer knows the host: its token is `unbound` or `expired` (R24). */
function gone(failure: CloudFailure): boolean {
  return failure.kind === 'refused' && failure.status === UNAUTHORIZED && ['unbound', 'expired'].includes(failure.code);
}

/** `asha --logout` (R23). */
export async function logout(ctx: Ctx, args: readonly string[], io: LoginIo): Promise<number> {
  if (args.length > 0) {
    ctx.stderr(`--logout takes nothing: ${JSON.stringify(args[0])}\n`);
    return EXIT.usage;
  }
  let host: BoundHost | undefined;
  try {
    host = await io.store.read();
  } catch (error) {
    if (!(error instanceof BindingCorrupt)) throw error;
    ctx.stderr(`⚠ ${visible(error.message)}\n`);
    return removeLocal(ctx, io, 'Removed the unreadable binding from this machine; remove the server on the website.');
  }
  if (host === undefined) return removeLocal(ctx, io, 'This server is not bound to a SimplyAutonomous.AI account.');
  return unbindAndRemove(ctx, io, host);
}

/** The status's last check-in, as `--cloud status` prints it. */
function lastCheckinLine(status: Awaited<ReturnType<LoginIo['store']['readStatus']>>, hostId: string): string {
  if (status?.hostId !== hostId) return 'none yet';
  if (status.result === 'ok') return `${status.at}, accepted`;
  if (status.result === 'clock_skew')
    return `${status.at}, refused: this machine's clock is ${String(status.skewMinutes ?? 0)} minutes off`;
  return `${status.at}, failed: ${visible(status.detail ?? status.result)}`;
}

/**
 * The relay's switches `--cloud` sets (Cloud Connect 2's R21, R27; Cloud Connect 5's R13): `live`, `telemetry` and
 * `sharing`, each `on` or `off`.
 */
const SWITCHES = ['live', 'telemetry', 'sharing'] as const;
type Switch = (typeof SWITCHES)[number];
const SWITCH_NAMES: Readonly<Record<Switch, string>> = { live: 'Live', telemetry: 'Telemetry', sharing: 'Sharing' };

/**
 * Cloud Connect 5's R13: what `asha --cloud sharing on` prints before it takes effect, in six statements (who can see
 * what, what an operator can send, what the agents can be made to do, the two statements of D-0040 (a), the sentence
 * on shared agents, and what each person can notice of the others). Drafted with the invitation's sentences in setup
 * `legal/terms-and-privacy/cloud-connect-5.md` (its section 6 holds these six); approved by the owner as written on 2026-11-29 at 10:52 PM US Central (harness decision record `web-cc5-legal-sentences`, answer (a)).
 * The second statement has one more sentence, on the applications that have an API of their own and the outside services
 * an operator may use, approved by the owner as written on 2026-12-16 (harness decision record
 * `chat-api-legal-sentences`, answer (a)); the website's `INVITE_FORM_SENTENCES[1]` holds the same string byte for byte. The
 * marks around the command in the owner's text are Markdown's, and no neighbour in either list has them, so it has none here.
 */
export const SHARING_STATEMENTS: readonly string[] = [
  'Sharing lets the accounts you invite on the SimplyAutonomous.AI website, and no others, open sessions on this server as operators. Turning it off ends their sessions within 5 seconds.',
  "An operator can send messages to this server's agents, answer them when they ask, and stop a channel, which stops its work for everyone on it. An operator can also use the applications on this server that have an API of their own, which may start their team when the operator sends them a message, and use outside services you have set up on this server, at your cost; asha --cloud apps off turns that off.",
  "The agents act on an operator's messages with every tool their recipes give them: they can run code on this machine in their containers, read, change and delete the channel's files and their workspaces, use the network, use this machine's GPU, memory and disk for as long as the work takes, add to the files and downloads counted against your account on the website, and start further agents where a recipe allows.",
  "The SimplyAutonomous.AI website shows each person only the conversations they started themselves: you will not see an operator's there, nor they yours. You can read everything at this machine, an operator's conversations included, in its local portal and its records.",
  'The agents on a shared server keep one working state for everyone who uses them, and may tell one person, or use in their work for them, what they learned from or made for another, you included. Sharing covers the whole server.',
  "Each person can notice a little of the others' use: the names of this server's channels, that an agent is busy (never with what or for whom), this machine's telemetry, and that their own work was stopped (never by whom).",
];

/** `--cloud`'s verbs, as its usage line names them. */
function cloudUsage(io: LoginIo): string {
  if (io.relay === undefined) return '--cloud takes one verb: status\n';
  const apps = io.apps === undefined ? '' : ', apps on|off';
  const hardware = io.hostFacts === undefined ? '' : ', hardware on [agree]|off';
  const inference = apps + hardware + (io.inference === undefined ? '' : `, or ${INFERENCE_USAGE}`);
  if (io.channels === undefined)
    return `--cloud takes status, all on|off, live on|off, telemetry on [agree]|off or sharing on|off${inference}\n`;
  return io.artifacts === undefined || io.thumbnailer === undefined
    ? `--cloud takes status, all on|off, live on|off, telemetry on [agree]|off, sharing on|off or channels off|watch|on with user=<id> and agree or agree=<user name>${inference}\n`
    : `--cloud takes status, all on|off, live on|off, telemetry on [agree]|off, sharing on|off, channels off|watch|on with user=<id> and agree or agree=<user name>, or artifacts on [agree]|off${inference}\n`;
}

/**
 * The verbs whose own module reads the words after them: `inference`, `apps` and `hardware`. Undefined where the verb is
 * another or the harness does not offer it, or the words are not its own: the caller's usage error says so.
 */
function ownWordsVerb(ctx: Ctx, io: LoginIo, args: readonly string[]): Promise<number> | undefined {
  const [verb, ...words] = args;
  const { inference, apps, hostFacts, store } = io;
  if (verb === 'inference' && inference !== undefined) return setInference(ctx, store, inference, words);
  if (verb === 'apps' && apps !== undefined) return setApps(ctx, store, apps, words);
  const hardware = verb === 'hardware' ? hardwareWords(words) : undefined;
  return hostFacts !== undefined && hardware !== undefined
    ? setHardware(ctx, { store, hostFacts }, hardware)
    : undefined;
}

/**
 * `asha --cloud status`, `--cloud live on|off`, `--cloud telemetry on|off` and `--cloud channels off|watch|on` (R23,
 * R24, R46; Cloud Connect 2's R21, R27; Cloud Connect 3's R36).
 */
export async function cloud(ctx: Ctx, args: readonly string[], io: LoginIo): Promise<number> {
  const [verb, value] = args;
  const { relay, channels, relayToken } = io;
  const which = SWITCHES.find((each) => each === verb);
  if (relay !== undefined && verb === 'all') return setAll(ctx, io, relay, args.slice(1));
  if (relay !== undefined && isTelemetryOn(args)) return telemetryOnWords(ctx, io, relay, args[2] === 'agree');
  if (relay !== undefined && which !== undefined && args.length === 2 && (value === 'on' || value === 'off'))
    return setSwitch(ctx, io, relay, which, value === 'on');
  const own = relay === undefined ? undefined : ownWordsVerb(ctx, io, args);
  if (own !== undefined) return own;
  const words = verb === 'channels' ? channelWords(args.slice(1)) : undefined;
  if (relay !== undefined && channels !== undefined && relayToken !== undefined && words !== undefined)
    return setChannels(ctx, { store: io.store, channels, relayToken }, words);
  const files = verb === 'artifacts' ? artifactWords(args.slice(1)) : undefined;
  const { artifacts, thumbnailer } = io;
  if (
    relay !== undefined &&
    artifacts !== undefined &&
    thumbnailer !== undefined &&
    relayToken !== undefined &&
    files !== undefined
  )
    return setArtifacts(ctx, { store: io.store, artifacts, relayToken, thumbnailer }, files);
  if (args.length !== 1 || verb !== 'status') {
    ctx.stderr(cloudUsage(io));
    return EXIT.usage;
  }
  return cloudStatus(ctx, io);
}

/** The words `telemetry on` and `telemetry on agree`. */
function isTelemetryOn(args: readonly string[]): boolean {
  return (
    args[0] === 'telemetry' && args[1] === 'on' && (args.length === 2 || (args.length === 3 && args[2] === 'agree'))
  );
}

/**
 * `asha --cloud telemetry on [agree]` (FM-E02-S01-T02, R12): a server held at text 3 or 4 is shown text 5 first and
 * renewed; any other goes on as the switch's command did.
 */
async function telemetryOnWords(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  agree: boolean,
): Promise<number> {
  const usage = usageIoOf(io);
  const renewed = usage === undefined ? undefined : await renewText5(ctx, usage, { agree });
  return renewed ?? setSwitch(ctx, io, relay, 'telemetry', true);
}

/** `all on`'s steps (cloud-connect-all R1), in its order: each the function the switch's own command runs. */
function allOnSteps(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  words: Extract<AllWords, { readonly on: true }>,
  hostId: string,
): AllStep[] {
  const { store, channels, relayToken, artifacts, thumbnailer, apps, inference, hostFacts } = io;
  const { user, agree, account } = words;
  return [
    { name: 'live', run: () => setSwitch(ctx, io, relay, 'live', true) },
    ...(channels === undefined || relayToken === undefined
      ? []
      : [
          {
            name: 'channels',
            run: () => setChannels(ctx, { store, channels, relayToken }, { mode: 'on', user, agree, account }),
          },
        ]),
    // After channels: the load figures are named by the channels text, so telemetry is on only once it is agreed.
    { name: 'telemetry', run: () => telemetryOn(ctx, io, relay, hostId) },
    ...(artifacts === undefined || thumbnailer === undefined || relayToken === undefined
      ? []
      : [
          {
            name: 'file storage',
            run: () => setArtifacts(ctx, { store, artifacts, relayToken, thumbnailer }, { on: true, agree }),
          },
        ]),
    ...(apps === undefined ? [] : [{ name: 'apps', run: () => setApps(ctx, store, apps, ['on']) }]),
    // FM-E01-S01-T01: the hardware notice, shown and agreed to as its own command takes it; the word `agree` given to
    // `all on` is the one it takes.
    ...(hostFacts === undefined
      ? []
      : [{ name: 'hardware', run: () => setHardware(ctx, { store, hostFacts }, { on: true, agree }) }]),
    // The owner's answer (b) to `cloud-all-includes-sharing`, 2026-12-05: "Yes, all means all". Last, its six
    // statements printed by its own command before it takes effect.
    { name: 'sharing', run: () => setSwitch(ctx, io, relay, 'sharing', true) },
    // Inference only where `models=` names its models: no model is guessed (AGENTS.md §3).
    ...(inference === undefined || words.inference.length === 0
      ? []
      : [{ name: 'inference', run: () => setInference(ctx, store, inference, ['on', ...words.inference]) }]),
  ];
}

/**
 * `all on`'s telemetry step (cloud-connect-all R1): `telemetry on`, but only where the text that names the load
 * figures, the channels agreement, is stored agreed for this binding; else it stays as it is and says why.
 */
async function telemetryOn(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  hostId: string,
): Promise<number> {
  const agreed = io.channels === undefined || agreementAccepted((await io.channels.stored(hostId))?.agreement?.number);
  if (agreed) return setSwitch(ctx, io, relay, 'telemetry', true);
  ctx.stderr('✗ telemetry is not turned on: the text that names it, the channels agreement, is not agreed to\n');
  return EXIT.failed;
}

/** `all off`'s steps (cloud-connect-all R3): all eight switches, none of which asks anything. */
function allOffSteps(ctx: Ctx, io: LoginIo, relay: NonNullable<LoginIo['relay']>): AllStep[] {
  const { store, channels, relayToken, artifacts, thumbnailer, apps, inference, hostFacts } = io;
  const off = { user: undefined, agree: false, account: undefined };
  return [
    ...(inference === undefined
      ? []
      : [{ name: 'inference', run: () => setInference(ctx, store, inference, ['off']) }]),
    { name: 'sharing', run: () => setSwitch(ctx, io, relay, 'sharing', false) },
    ...(hostFacts === undefined
      ? []
      : [{ name: 'hardware', run: () => setHardware(ctx, { store, hostFacts }, { on: false, agree: false }) }]),
    ...(apps === undefined ? [] : [{ name: 'apps', run: () => setApps(ctx, store, apps, ['off']) }]),
    ...(artifacts === undefined || thumbnailer === undefined || relayToken === undefined
      ? []
      : [
          {
            name: 'file storage',
            run: () => setArtifacts(ctx, { store, artifacts, relayToken, thumbnailer }, { on: false, agree: false }),
          },
        ]),
    ...(channels === undefined || relayToken === undefined
      ? []
      : [{ name: 'channels', run: () => setChannels(ctx, { store, channels, relayToken }, { mode: 'off', ...off }) }]),
    { name: 'telemetry', run: () => setSwitch(ctx, io, relay, 'telemetry', false) },
    { name: 'live', run: () => setSwitch(ctx, io, relay, 'live', false) },
  ];
}

/** cloud-connect-all R4: where inference is off and no model was named, the words that turn it on; read after the steps. */
async function leftAlone(io: LoginIo, hostId: string): Promise<string[]> {
  const inference = io.inference === undefined || (await io.inference.files.stored(hostId))?.on === true;
  return inference
    ? []
    : [
        'Remote inference is left off, since it needs its models named: asha --cloud all on models=<id>[,<id>…] turns it on too.',
      ];
}

/** `asha --cloud all on|off` (cloud-connect-all R1 to R5): every switch by its own command's function. */
async function setAll(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  args: readonly string[],
): Promise<number> {
  const words = allWords(args);
  if (words === undefined) {
    ctx.stderr(cloudUsage(io));
    return EXIT.usage;
  }
  let binding: Binding | undefined;
  try {
    binding = await io.store.readBinding();
  } catch (error) {
    if (!(error instanceof BindingCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  if (binding === undefined) {
    ctx.stderr('This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n');
    return EXIT.failed;
  }
  if (!words.on) return allOff(ctx, allOffSteps(ctx, io, relay));
  const { hostId } = binding;
  return allOn(ctx, allOnSteps(ctx, io, relay, words, hostId), () =>
    words.inference.length > 0 ? Promise.resolve([]) : leftAlone(io, hostId),
  );
}

/**
 * A switch asked for what it already holds: nothing would change, a plain success (the owner, 2026-12-01). Sharing asked
 * on when it is on says its six statements again (R213), so an owner who agreed before their words grew is told them.
 */
function alreadyHolds(ctx: Ctx, which: Switch, on: boolean): number {
  ctx.stdout(`✓ ${which} already ${on ? 'on' : 'off'}\n`);
  if (which === 'sharing' && on) ctx.stdout(`\n${SHARING_STATEMENTS.join('\n\n')}\n`);
  return EXIT.ok;
}

/** Stores one switch for this binding (R21, R27): the daemon reads it within 2 s and, for `live`, checks in at once. */
async function setSwitch(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  which: Switch,
  on: boolean,
): Promise<number> {
  let binding: Binding | undefined;
  let settings: RelaySettings;
  try {
    binding = await io.store.readBinding();
    if (binding === undefined) {
      ctx.stderr('This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n');
      return EXIT.failed;
    }
    settings = await relay.settings(binding.hostId);
  } catch (error) {
    if (!(error instanceof BindingCorrupt) && !(error instanceof RelayFileCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  if (settings[which] === on) return alreadyHolds(ctx, which, on);
  // CC5's R13: the six statements come before sharing takes effect.
  if (which === 'sharing' && on) ctx.stdout(`${SHARING_STATEMENTS.join('\n\n')}\n\n`);
  await relay.writeSettings({ ...settings, [which]: on });
  ctx.stdout(`${SWITCH_NAMES[which]} is ${on ? 'on' : 'off'} for this server.\n`);
  if (which === 'sharing' && !on)
    ctx.stdout("The daemon closes every operator's session within 5 seconds and checks in at once.\n");
  return EXIT.ok;
}

/**
 * The relay's lines of `--cloud status` (R21, R27, R49): the switches, with the hardware line after them (FM-E01-S01-T01),
 * and what the daemon last said of the relay.
 */
function relayLines(settings: RelaySettings, status: RelayStatus | undefined, hardware: readonly string[]): string[] {
  const lines = [
    `live:           ${settings.live ? 'on' : 'off (asha --cloud live on turns it on)'}`,
    `telemetry:      ${settings.telemetry ? 'on' : 'off (asha --cloud telemetry on turns it on)'}`,
    `sharing:        ${settings.sharing ? 'on' : 'off (asha --cloud sharing on turns it on)'}`,
    ...hardware,
  ];
  const doorbell = status?.subscribedAt === undefined ? 'not subscribed' : `subscribed ${status.subscribedAt}`;
  if (status === undefined) return [...lines, 'relay:          not reported by the daemon yet'];
  const state = { off: 'off', standing_by: 'standing by', in_session: 'in session' }[status.state];
  return [
    ...lines,
    `relay:          ${status.relayOff === true ? "off: this stage's relay is not enabled" : state}`,
    `open sessions:  ${String(status.sessions)}`,
    `doorbell:       ${doorbell}`,
    ...(status.capped === undefined ? [] : [`limit reached:  ${status.capped.scope}, until ${status.capped.until}`]),
    // CC5's R14: each shared person by user name, role and the daemon user their conversations carry here.
    ...(status.shared ?? []).map(
      (each) => `shared with:    ${visible(each.userName)}, ${each.role}, user=${each.user}`,
    ),
  ];
}

/**
 * The relay's, this machine's (memory and models in use), the channels' and the files' lines of `--cloud status`, each
 * where this harness stores or reads them; `ok` is false when a reading of this machine failed.
 */
async function statusRelayLines(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  hostId: string,
): Promise<{ readonly lines: string[]; readonly ok: boolean }> {
  const status = await relay.status(hostId);
  const hardware = io.hostFacts === undefined ? { lines: [], ok: true } : await hardwareLines(io.hostFacts, hostId);
  const lines = [
    ...relayLines(await relay.settings(hostId), status, hardware.lines),
    ...(io.inference === undefined ? [] : await inferenceLines(io.inference, hostId, status)),
    ...(io.apps === undefined ? [] : await appLines(io.apps, hostId)),
  ];
  const machine = io.host === undefined ? { lines: [], ok: true } : await hostLines(io.host);
  const channels = io.channels === undefined ? [] : await channelLines(ctx, io.channels, hostId);
  const files = io.artifacts === undefined ? [] : await artifactLines(io.artifacts, hostId);
  return { lines: [...lines, ...machine.lines, ...channels, ...files], ok: machine.ok && hardware.ok };
}

/**
 * `asha --cloud status` (R23, R24, R46; Cloud Connect 2's R21, R27, R49). Exits 1 when a reading of this machine the
 * relay's lines include failed (memory could not be read, or the daemon should have said its models and did not).
 */
async function cloudStatus(ctx: Ctx, io: LoginIo): Promise<number> {
  let binding: Binding | undefined;
  let status: Awaited<ReturnType<LoginIo['store']['readStatus']>>;
  let relay: string[] = [];
  let readings = true;
  try {
    binding = await io.store.readBinding();
    status = await io.store.readStatus();
    if (binding !== undefined && io.relay !== undefined) {
      const lines = await statusRelayLines(ctx, io, io.relay, binding.hostId);
      relay = lines.lines;
      readings = lines.ok;
    }
  } catch (error) {
    if (!(error instanceof BindingCorrupt) && !(error instanceof RelayFileCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  if (binding === undefined) {
    const refused = status?.result === 'unbound' || status?.result === 'expired';
    ctx.stdout(
      refused
        ? `${NO_LONGER_BOUND}\n`
        : 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n',
    );
    return EXIT.ok;
  }
  const expired = Date.parse(binding.tokenExpiresAt) <= ctx.now();
  const next =
    status?.hostId === binding.hostId && status.nextAt !== undefined ? status.nextAt : 'when the daemon next starts';
  ctx.stdout(
    [
      `bound to:       ${visible(binding.userName)}`,
      `server name:    ${visible(binding.name)}`,
      `cloud:          ${visible(binding.cloud)}`,
      `token expires:  ${visible(binding.tokenExpiresAt)}${expired ? ' (expired: run asha --login to bind it again)' : ''}`,
      `last check-in:  ${visible(lastCheckinLine(status, binding.hostId))}`,
      `next check-in:  ${visible(next)}`,
      ...relay.map(visible),
      '',
    ].join('\n'),
  );
  return readings ? EXIT.ok : EXIT.failed;
}

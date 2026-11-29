// `asha --login`, `asha --logout` and `asha --cloud status` (Cloud Connect 1, docs/plans/cloud-connect-binding.md; the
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
import {
  AGREEMENT_NUMBER,
  ChannelFiles,
  agreementText,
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
import { channelLines, channelWords, setChannels } from './cloud-channels.js';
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
 * hyphen. Matches `"'"` in `"Andrew's Mac"`; does not match `"lab-mac 2.local"`.
 * https://regex101.com/?regex=%5B%5EA-Za-z0-9%20._-%5D&testString=Andrew%27s%20Mac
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
    'The cloud has already bound this server, so it may now be listed on the SimplyAutonomous.AI website; it can be removed at /account/hosts. Run asha --login again to bind it.',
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
  readonly channels?: Pick<ChannelFiles, 'stored' | 'write'>;
  readonly relayToken?: RequestRelayToken;
  /**
   * Cloud Connect 4's artifacts.json (the web plan cloud-connect-artifacts R3). Absent, `--login` treats `artifacts` as
   * not offered and `--cloud` knows no `artifacts` verb.
   */
  readonly artifacts?: Pick<ArtifactFiles, 'stored' | 'write'>;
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
    relayToken: relayTokenRequest({ fetch: ctx.fetch, schedule: timerSchedule }),
  };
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
  /** `user=<id>`, or undefined for the login name. */
  readonly user: string | undefined;
}

/** `--login`'s words: `no-browser`, `agree`, `user=<id>` and `cloud=<address>`, each at most once. */
function loginWords(ctx: Ctx, args: readonly string[]): LoginWords | undefined {
  let cloud: string | undefined;
  let user: string | undefined;
  let noBrowser = false;
  let agree = false;
  for (const arg of args) {
    if (arg === 'no-browser' && !noBrowser) noBrowser = true;
    else if (arg === 'agree' && !agree) agree = true;
    else if (arg.startsWith('cloud=') && cloud === undefined) cloud = arg.slice('cloud='.length);
    else if (arg.startsWith('user=') && user === undefined) user = arg.slice('user='.length);
    else {
      ctx.stderr(
        `--login takes only no-browser, agree, user=<id> and cloud=<address>, each once: ${JSON.stringify(arg)}\n`,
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
  return { cloud: address.origin, noBrowser, agree, user };
}

/** Cloud Connect 2's telemetry lines (the web plan's Telemetry, R27), printed before the code where `relay` is true. */
const TELEMETRY_LINES = [
  "While you have this server's page open, the account you bind can also see its load:",
  'CPU, memory, free disk, the number of running agents and the ids of the loaded models,',
  'every 15 seconds, encrypted between your browser and your server and stored nowhere.',
  'Turn it off at any time on this machine:  asha --cloud telemetry off',
].join('\n');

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
  /** The binding Enter chose to replace, kept until `bind/start` has answered and no refusal stands (R54, R1). */
  private stale: BoundHost | undefined;
  private readonly cloud: string;
  private readonly noBrowser: boolean;
  private readonly agree: boolean;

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

  async run(): Promise<number> {
    this.armInterrupt();
    const refused = await this.prepare();
    if (refused !== undefined) return refused;
    const name = serverName(this.io.hostName());
    if (name === '') throw new Error("this computer's name is empty: the server cannot be named after it");
    this.out(`This server is named ${name}, after this computer; you can rename it on the website.`);
    return this.attempts(this.io.newKey(), name);
  }

  /** The home checked and made, and a binding already here offered for rebinding: an exit code ends the run. */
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
    return existing === undefined ? undefined : this.rebind(existing);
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

  /** R54: a bound host names its account; Enter unbinds it and goes on (undefined), Ctrl-C keeps it (an exit code). */
  private async rebind(existing: BoundHost): Promise<number | undefined> {
    const { userName } = existing.binding;
    this.out(
      `This server is bound to ${visible(userName)}. Press Enter to unbind it and bind again, or Ctrl-C to keep it.`,
    );
    if (!this.ctx.input.isTerminal) {
      this.ctx.stderr('✗ not at a terminal, so the binding is kept: run asha --logout first, then asha --login\n');
      return EXIT.failed;
    }
    const pressed = await this.enter();
    if (pressed !== 'enter') {
      this.out(`The binding to ${visible(userName)} is kept.`);
      return pressed === INTERRUPTED ? EXIT.interrupted : EXIT.failed;
    }
    // A login name that cannot be the user is refused only where `bind/start` offers channels (R1), which only it says:
    // so the old binding stays until then, and a refusal, or a cloud that does not answer, finds it unchanged.
    if ('refusal' in this.user) {
      this.stale = existing;
      return undefined;
    }
    const removed = await unbindAndRemove(this.ctx, this.io, existing);
    return removed === EXIT.ok ? undefined : removed;
  }

  /** The binding `rebind` kept, unbound and removed now that `bind/start` has answered and nothing refuses: an exit code. */
  private async removeStale(): Promise<number> {
    const { stale } = this;
    this.stale = undefined;
    return stale === undefined ? EXIT.ok : unbindAndRemove(this.ctx, this.io, stale);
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
        (await this.agreeToFiles()) === INTERRUPTED
      )
        return INTERRUPTED;
    }
    if ((await this.removeStale()) !== EXIT.ok) return 'failed';
    await this.show(started.value);
    return this.poll(key, started.value);
  }

  /**
   * R1: the agreement's text, after `bind/start` and before the code; Enter at a terminal, or the word `agree`, goes on.
   * Ctrl-C, a closed terminal, or no terminal and no `agree`, end the attempt with nothing bound.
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
      this.agreement = { number: AGREEMENT_NUMBER, at: at(), how: 'flag' };
      return 'agreed';
    }
    if (!this.ctx.input.isTerminal) return 'usage';
    const pressed = await this.enter();
    if (pressed !== 'enter') return pressed === INTERRUPTED ? INTERRUPTED : 'failed';
    this.agreement = { number: AGREEMENT_NUMBER, at: at(), how: 'terminal' };
    return 'agreed';
  }

  /**
   * Cloud Connect 4's R3: the files text; Enter at a terminal, or the word `agree`, gives the agreement; `no`, a closed
   * terminal, or no terminal and no `agree`, declines it, and the binding goes on without file storage.
   */
  private async agreeToFiles(): Promise<'answered' | Interrupted> {
    if (this.files !== undefined) return 'answered';
    this.out(filesAgreementText());
    const at = (): string => new Date(this.ctx.now()).toISOString();
    if (this.agree) {
      this.files = { number: FILES_AGREEMENT_NUMBER, at: at(), how: 'flag' };
      return 'answered';
    }
    if (!this.ctx.input.isTerminal) {
      this.files = null;
      return 'answered';
    }
    const line = await this.wait(readAnswer(this.ctx.input, this.stop.signal));
    if (line === INTERRUPTED || this.stop.signal.aborted) return INTERRUPTED;
    this.files = line?.trim() === '' ? { number: FILES_AGREEMENT_NUMBER, at: at(), how: 'terminal' } : null;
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
      this.out('The daemon running now checks in from its next start (asha --stop; any command starts it again).');
    if (this.offered.relay !== true) {
      this.out(`Bound to ${visible(value.userName)}.`);
      await this.storeTelemetry(value.hostId, false);
      return 'bound';
    }
    if (this.offered.channels === true) return this.askChannels(value.hostId, value.userName);
    return this.askTelemetry(value.hostId, value.userName);
  }

  /**
   * R1: at a terminal without `agree`, the question naming the bound account; Enter opens the channels and telemetry,
   * Ctrl-C or a closed terminal leaves both off. The agreement and the user are stored either way.
   */
  private async askChannels(hostId: string, userName: string): Promise<Attempt> {
    const { agreement, user } = this;
    if (agreement === undefined || 'refusal' in user || this.io.channels === undefined)
      throw new Error('channels were offered, but the agreement was not given before the code');
    let on = true;
    if (agreement.how === 'terminal') {
      this.out(
        `Bound to ${visible(userName)}. If this is your own account, press Enter to let its browser read and write this server's channels and see its load; Ctrl-C leaves them off.`,
      );
      on = (await this.enter()) === 'enter';
    } else this.out(`Bound to ${visible(userName)}.`);
    await this.io.channels.write({ hostId, mode: on ? 'on' : 'off', agreement, user: user.user });
    if (this.files !== undefined && this.io.artifacts !== undefined)
      await this.io.artifacts.write({ hostId, on: this.files !== null, agreement: this.files });
    await this.storeTelemetry(hostId, on);
    this.out(`${CHANNELS_LAST[on ? 'on' : 'off'](visible(userName))} asha --logout undoes the binding.`);
    return 'bound';
  }

  /**
   * R27: telemetry on only after the Enter of the question that names the bound account, at a terminal, or with the
   * word `agree` without one; Ctrl-C, a closed terminal or neither keep the binding with it off.
   */
  private async askTelemetry(hostId: string, userName: string): Promise<Attempt> {
    if (!this.ctx.input.isTerminal) {
      this.out(`Bound to ${visible(userName)}.`);
      await this.storeTelemetry(hostId, this.agree);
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
  private async storeTelemetry(hostId: string, telemetry: boolean): Promise<void> {
    if (this.io.relay === undefined) return;
    await this.io.relay.writeSettings({ hostId, live: true, telemetry });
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

/** The relay's switches `--cloud` sets (Cloud Connect 2's R21, R27): `live` and `telemetry`, each `on` or `off`. */
const SWITCHES = ['live', 'telemetry'] as const;
type Switch = (typeof SWITCHES)[number];

/** `--cloud`'s verbs, as its usage line names them. */
function cloudUsage(io: LoginIo): string {
  if (io.relay === undefined) return '--cloud takes one verb: status\n';
  if (io.channels === undefined) return '--cloud takes status, live on|off or telemetry on|off\n';
  return io.artifacts === undefined
    ? '--cloud takes status, live on|off, telemetry on|off or channels off|watch|on with user=<id> and agree\n'
    : '--cloud takes status, live on|off, telemetry on|off, channels off|watch|on with user=<id> and agree, or artifacts on [agree]|off\n';
}

/**
 * `asha --cloud status`, `--cloud live on|off`, `--cloud telemetry on|off` and `--cloud channels off|watch|on` (R23,
 * R24, R46; Cloud Connect 2's R21, R27; Cloud Connect 3's R36).
 */
export async function cloud(ctx: Ctx, args: readonly string[], io: LoginIo): Promise<number> {
  const [verb, value] = args;
  const { relay, channels, relayToken } = io;
  const which = SWITCHES.find((each) => each === verb);
  if (relay !== undefined && which !== undefined && args.length === 2 && (value === 'on' || value === 'off'))
    return setSwitch(ctx, io, relay, which, value === 'on');
  const words = verb === 'channels' ? channelWords(args.slice(1)) : undefined;
  if (relay !== undefined && channels !== undefined && relayToken !== undefined && words !== undefined)
    return setChannels(ctx, { store: io.store, channels, relayToken }, words);
  const files = verb === 'artifacts' ? artifactWords(args.slice(1)) : undefined;
  const { artifacts } = io;
  if (relay !== undefined && artifacts !== undefined && relayToken !== undefined && files !== undefined)
    return setArtifacts(ctx, { store: io.store, artifacts, relayToken }, files);
  if (args.length !== 1 || verb !== 'status') {
    ctx.stderr(cloudUsage(io));
    return EXIT.usage;
  }
  return cloudStatus(ctx, io);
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
  await relay.writeSettings({ ...settings, [which]: on });
  ctx.stdout(`${which === 'live' ? 'Live' : 'Telemetry'} is ${on ? 'on' : 'off'} for this server.\n`);
  return EXIT.ok;
}

/** The relay's lines of `--cloud status` (R21, R27, R49): the switches, and what the daemon last said of the relay. */
function relayLines(settings: RelaySettings, status: RelayStatus | undefined): string[] {
  const lines = [
    `live:           ${settings.live ? 'on' : 'off (asha --cloud live on turns it on)'}`,
    `telemetry:      ${settings.telemetry ? 'on' : 'off (asha --cloud telemetry on turns it on)'}`,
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
  ];
}

/** The relay's, the channels' and the files' lines of `--cloud status`, each where this harness stores them. */
async function statusRelayLines(
  ctx: Ctx,
  io: LoginIo,
  relay: NonNullable<LoginIo['relay']>,
  hostId: string,
): Promise<string[]> {
  const lines = relayLines(await relay.settings(hostId), await relay.status(hostId));
  const channels = io.channels === undefined ? [] : await channelLines(ctx, io.channels, hostId);
  const files = io.artifacts === undefined ? [] : await artifactLines(io.artifacts, hostId);
  return [...lines, ...channels, ...files];
}

/** `asha --cloud status` (R23, R24, R46; Cloud Connect 2's R21, R27, R49). */
async function cloudStatus(ctx: Ctx, io: LoginIo): Promise<number> {
  let binding: Binding | undefined;
  let status: Awaited<ReturnType<LoginIo['store']['readStatus']>>;
  let relay: string[] = [];
  try {
    binding = await io.store.readBinding();
    status = await io.store.readStatus();
    if (binding !== undefined && io.relay !== undefined)
      relay = await statusRelayLines(ctx, io, io.relay, binding.hostId);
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
  return EXIT.ok;
}

// `asha --cloud channels off|watch|on` and `--cloud status`'s three channel lines (Cloud Connect 3, the web plan
// cloud-connect-live-channels, "The agreement at login"; R1, R2, R25, R36). Lowering the mode asks nothing; raising it
// to a mode the stored agreement does not cover first asks the mint, with the host's own token, whether the stage
// allows channels for this account, then prints R1's text and takes Enter at a terminal or the word `agree` without
// one, and stores the agreement. Raising the mode at all then names the bound account, as `--login`'s second question
// does: Enter at a terminal, or without one `agree=<user name>` naming that account (the security review of
// 2026-11-30, M1), so an agreement stored with channels left off opens nothing by itself. Only `asha --cloud
// telemetry` changes telemetry (Cloud Connect 2's R27).

import { BindingCorrupt, type BoundHost } from '../daemon/cloud/binding.js';
import {
  AGREEMENT_NUMBER,
  agreementAccepted,
  storedAgreement,
  storedAgreementText,
} from '../daemon/cloud/agreement-number.js';
import {
  agreementText,
  effectiveMode,
  sayUserProblem,
  type ChannelFiles,
  type ChannelSettings,
  type WebsiteReport,
} from '../daemon/cloud/channel-settings.js';
import { HostSigner } from '../daemon/cloud/client.js';
import type { RelayGrant, RelayTokenAnswer, RequestRelayToken } from '../daemon/cloud/relay-api.js';
import { RelayFileCorrupt } from '../daemon/cloud/relay-settings.js';
import { EXIT } from '../shared/lines.js';
import { loginNameToUserId } from '../shared/protocol.js';
import { visible } from '../shared/visible.js';
import type { Ctx } from './commands.js';
import { defaultUserOf } from './default-user.js';
import { readAnswer } from './interactive.js';

type ChannelMode = ChannelSettings['mode'];
type Agreement = NonNullable<ChannelSettings['agreement']>;

const MODES: readonly ChannelMode[] = ['off', 'watch', 'on'];

/** What `--cloud channels` needs beyond the CLI's context. */
export interface ChannelIo {
  readonly store: { readonly read: () => Promise<BoundHost | undefined> };
  readonly channels: Pick<ChannelFiles, 'stored' | 'write'>;
  readonly relayToken: RequestRelayToken;
}

/** `--cloud channels`'s words: the mode, then `user=<id>` and `agree` or `agree=<user name>`, each at most once. */
interface ChannelWords {
  readonly mode: ChannelMode;
  readonly user: string | undefined;
  readonly agree: boolean;
  /** `agree=<user name>`'s name: without a terminal, the mode is raised only where it is the bound account's. */
  readonly account: string | undefined;
}

const AGREE_IS = 'agree=';

/**
 * The word `agree` (no name) or `agree=<user name>` (its name), as `--login` and `--cloud channels` take it (the
 * security review of 2026-11-30, M1); undefined for any other word, `agree=` with no name among them.
 */
export function agreeWord(arg: string): { readonly account: string | undefined } | undefined {
  if (arg === 'agree') return { account: undefined };
  return arg.startsWith(AGREE_IS) && arg.length > AGREE_IS.length ? { account: arg.slice(AGREE_IS.length) } : undefined;
}

/** The words after `channels`, or undefined when they are not `off|watch|on [user=<id>] [agree|agree=<user name>]`. */
export function channelWords(args: readonly string[]): ChannelWords | undefined {
  const [first, ...rest] = args;
  const mode = MODES.find((each) => each === first);
  if (mode === undefined) return undefined;
  const users = rest.filter((arg) => arg.startsWith('user='));
  const agrees = rest.flatMap((arg) => agreeWord(arg) ?? []);
  if (users.length > 1 || agrees.length > 1 || users.length + agrees.length !== rest.length) return undefined;
  const [agree] = agrees;
  return { mode, user: users[0]?.slice('user='.length), agree: agree !== undefined, account: agree?.account };
}

/** The line a stored mode is said with. */
const MODE_LINES: Readonly<Record<ChannelMode, string>> = {
  on: "Channels are on for this server: its account's browser can read and write them.",
  watch: "Channels are watch-only for this server: its account's browser can read them, not write to them.",
  off: 'Channels are off for this server.',
};

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';

/** `asha --cloud channels off|watch|on [user=<id>] [agree]` (R36). */
export async function setChannels(ctx: Ctx, io: ChannelIo, words: ChannelWords): Promise<number> {
  const problem = words.user === undefined ? undefined : sayUserProblem(words.user);
  if (problem !== undefined) {
    ctx.stderr(`✗ user=: ${problem}\n`);
    return EXIT.usage;
  }
  let host: BoundHost | undefined;
  let stored: ChannelSettings | undefined;
  try {
    host = await io.store.read();
    if (host === undefined) {
      ctx.stderr(NOT_BOUND);
      return EXIT.failed;
    }
    stored = await io.channels.stored(host.binding.hostId);
  } catch (error) {
    if (!(error instanceof BindingCorrupt) && !(error instanceof RelayFileCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  const user = words.user ?? stored?.user ?? loginUser(ctx);
  if (user === undefined) return EXIT.failed;
  const current: ChannelSettings = stored ?? { hostId: host.binding.hostId, mode: 'off', agreement: null, user };
  const needed = needsAgreement(current, words.mode);
  // Asked for what already holds, nothing would change: a plain success, nothing asked (the owner, 2026-12-01). A
  // mode the stored agreement no longer covers is `needed`, so it is never this.
  if (!needed && current.mode === words.mode && current.user === user) {
    ctx.stdout(`✓ channels already ${words.mode}\n`);
    return EXIT.ok;
  }
  const agreement = needed ? await agreeAgain(ctx, io, host, user, words.agree) : current;
  if (typeof agreement === 'number') return agreement;
  if (needed || MODES.indexOf(words.mode) > MODES.indexOf(current.mode)) {
    const confirmed = await confirmAccount(ctx, host.binding.userName, words);
    if (confirmed !== EXIT.ok) return confirmed;
  }
  await io.channels.write({ ...current, mode: words.mode, user, agreement: agreement.agreement });
  ctx.stdout(`${MODE_LINES[words.mode]}\n`);
  return EXIT.ok;
}

/** The converted login name, checked as `say`'s user (R1), or undefined once the refusal is printed. */
function loginUser(ctx: Ctx): string | undefined {
  const resolved = defaultUserOf(ctx.loginName, (user) => sayUserProblem(user, true));
  if ('refusal' in resolved) {
    ctx.stderr(`✗ ${resolved.refusal}\n`);
    return undefined;
  }
  if (resolved.note !== undefined) ctx.stderr(`› ${resolved.note}\n`);
  return resolved.user;
}

/**
 * Whether going to `mode` needs the agreement shown again (R36): a mode above off, not below the stored one, that the
 * stored agreement does not cover. Lowering asks nothing, even where the agreement is for an older text.
 */
function needsAgreement(current: ChannelSettings, mode: ChannelMode): boolean {
  return (
    mode !== 'off' &&
    !agreementAccepted(current.agreement?.number) &&
    MODES.indexOf(mode) >= MODES.indexOf(current.mode)
  );
}

const INTERRUPTED = Symbol('interrupted');

/**
 * Raising the mode names the bound account, as `--login`'s second question does (the security review of 2026-11-30,
 * M1): at a terminal Enter goes on, Ctrl-C or a closed terminal changes nothing; without one only `agree=<user name>`
 * naming that account goes on. EXIT.ok to go on, else the exit code, nothing changed.
 */
async function confirmAccount(ctx: Ctx, userName: string, words: ChannelWords): Promise<number> {
  if (!ctx.input.isTerminal) {
    if (words.account === userName) return EXIT.ok;
    ctx.stderr(
      words.account === undefined
        ? '✗ without a terminal, channels open only with agree=<user name>, naming the account this server is bound to, so nothing is changed\n'
        : `✗ agree=${visible(words.account)} does not name the account this server is bound to, so nothing is changed\n`,
    );
    return EXIT.usage;
  }
  const what = words.mode === 'on' ? 'read and write' : 'read';
  ctx.stdout(
    `This server is bound to ${visible(userName)}. If this is your own account, press Enter to let its browser ${what} this server's channels; Ctrl-C changes nothing.\n`,
  );
  const stop = new AbortController();
  const interrupted = ctx.interrupt().then(() => {
    stop.abort();
    return INTERRUPTED;
  });
  const line = await Promise.race([readAnswer(ctx.input, stop.signal), interrupted]);
  if (line === INTERRUPTED || aborted(stop.signal)) return EXIT.interrupted;
  return line === undefined ? EXIT.failed : EXIT.ok;
}

/** Whether Ctrl-C has stopped the command: read anew after each wait. */
function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The stage asked, the text shown and agreed to: the new agreement, or the exit code that ends the command. */
async function agreeAgain(
  ctx: Ctx,
  io: ChannelIo,
  host: BoundHost,
  user: string,
  agree: boolean,
): Promise<{ readonly agreement: Agreement } | number> {
  const stop = new AbortController();
  const interrupted = ctx.interrupt().then(() => {
    stop.abort();
    return INTERRUPTED;
  });
  const refusal = await stageRefusal(ctx, io, host, stop.signal);
  if (aborted(stop.signal)) return EXIT.interrupted;
  if (refusal !== undefined) {
    ctx.stderr(`✗ ${visible(refusal)}, so nothing is changed\n`);
    return EXIT.failed;
  }
  ctx.stdout(`${agreementText(user)}\n`);
  const at = (): string => new Date(ctx.now()).toISOString();
  if (agree) return { agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: at(), how: 'flag' } };
  if (!ctx.input.isTerminal) return EXIT.usage;
  const line = await Promise.race([readAnswer(ctx.input, stop.signal), interrupted]);
  if (line === INTERRUPTED || aborted(stop.signal)) return EXIT.interrupted;
  if (line === undefined) return EXIT.failed;
  return { agreement: { number: storedAgreement(AGREEMENT_NUMBER), at: at(), how: 'terminal' } };
}

/**
 * R36: `POST /hosts/relay-token` with the host's own token, a `clock_skew` corrected once. Undefined when the answer
 * carries `channels: true`, else why the stage does not allow them or could not be asked.
 */
function stageRefusal(ctx: Ctx, io: ChannelIo, host: BoundHost, signal: AbortSignal): Promise<string | undefined> {
  return askStage(ctx, io.relayToken, host, signal, 'channels', (grant) =>
    grant.channels ? undefined : "this stage does not allow channels for this server's account",
  );
}

/**
 * The relay token asked with the host's own token, a `clock_skew` corrected once, and its grant judged by `judge`:
 * undefined when it allows, else why not or why the stage could not be asked. Cloud Connect 4's `--cloud artifacts`
 * asks the same way.
 */
export async function askStage(
  ctx: Ctx,
  relayToken: RequestRelayToken,
  host: BoundHost,
  signal: AbortSignal,
  what: string,
  judge: (grant: RelayGrant) => string | undefined,
): Promise<string | undefined> {
  const signer = new HostSigner(host.key.privateKey, ctx.now);
  const ask = (): Promise<RelayTokenAnswer> =>
    relayToken(host.binding.cloud, host.binding.hostId, signer, host.token, signal);
  let answer = await ask();
  if (answer.kind === 'clock_skew') {
    signer.correct(answer.serverTime);
    answer = await ask();
  }
  if (answer.kind === 'ok') return judge(answer.grant);
  if (answer.kind === 'off') return "this stage's relay is not enabled";
  return `cannot ask the cloud whether this stage allows ${what} (${unanswered(answer)})`;
}

/** Why the mint gave no grant, in a few words. */
function unanswered(answer: Exclude<RelayTokenAnswer, { kind: 'ok' } | { kind: 'off' }>): string {
  if (answer.kind === 'unreachable' || answer.kind === 'failed') return answer.detail;
  if (answer.kind === 'unavailable') return `the cloud answered ${String(answer.status)}`;
  if (answer.kind === 'capped') return `limit reached: ${answer.scope}, until ${answer.until}`;
  if (answer.kind === 'unbound') return `the cloud no longer knows this server: ${answer.code}`;
  return "this machine's clock is off from the cloud's";
}

/** The mode in words (R36): what the relay acts on, and the command that changes it. */
function modeWords(settings: ChannelSettings): string {
  const effective = effectiveMode(settings);
  if (effective.mode === 'on') return "on: this account's browser can read and write them";
  if (effective.mode === 'watch') return "watch: this account's browser can read them, not write to them";
  return 'reason' in effective && effective.reason === 'not_agreed' && settings.mode !== 'off'
    ? `off until agreed: ${settings.mode} is stored without the current agreement (asha --cloud channels ${settings.mode} shows it)`
    : 'off (asha --cloud channels on turns them on)';
}

function agreementWords(agreement: Agreement | null): string {
  if (agreement === null) return 'not agreed';
  const how = agreement.how === 'terminal' ? 'at the terminal' : 'with the word agree';
  const older = agreementAccepted(agreement.number)
    ? ''
    : `; not the current text ${String(AGREEMENT_NUMBER)}, so channels stay off`;
  return `${agreement.at}, text ${storedAgreementText(agreement.number)}, ${how}${older}`;
}

const WEBSITE_INDENT = ' '.repeat('website:        '.length);

/** The website lines of `--cloud status` (R36): each open session by its caller and opening time, and the last action. */
function websiteLines(report: WebsiteReport | undefined): string[] {
  if (report === undefined)
    return ['website:        not reported by the daemon yet', 'last action:    not reported by the daemon yet'];
  const count = report.sessions.length;
  const noun = count === 1 ? 'session' : 'sessions';
  const open = count === 0 ? 'no session open' : `${String(count)} ${noun} open`;
  const last =
    report.last === null
      ? 'none from the website since the daemon started'
      : `${report.last.action} by caller ${report.last.cal} at ${report.last.at}`;
  return [
    `website:        ${open}, as of ${report.at}`,
    ...report.sessions.map((each) => `${WEBSITE_INDENT}caller ${each.cal}, opened ${each.openedAt}`),
    `last action:    ${last}`,
  ];
}

/**
 * `--cloud status`'s channel lines (R36): the mode, the agreement and the user `say` posts as — the stored one, else
 * the login name converted, as the daemon takes it — and what the daemon last reported of the website.
 */
export async function channelLines(
  ctx: Ctx,
  channels: Pick<ChannelFiles, 'stored' | 'report'>,
  hostId: string,
): Promise<string[]> {
  const settings = (await channels.stored(hostId)) ?? {
    hostId,
    mode: 'off',
    agreement: null,
    user: loginNameToUserId(ctx.loginName()),
  };
  return [
    `channels:       ${modeWords(settings)}`,
    `agreement:      ${agreementWords(settings.agreement)}`,
    `website user:   ${settings.user}`,
    ...websiteLines(await channels.report(hostId)),
  ];
}

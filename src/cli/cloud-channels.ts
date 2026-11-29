// `asha --cloud channels off|watch|on` and `--cloud status`'s three channel lines (Cloud Connect 3, the web plan
// cloud-connect-live-channels, "The agreement at login"; R1, R2, R25, R36). Lowering the mode asks nothing; raising it
// to a mode the stored agreement does not cover first asks the mint, with the host's own token, whether the stage
// allows channels for this account, then prints R1's text and takes Enter at a terminal or the word `agree` without
// one, and stores the agreement. Only `asha --cloud telemetry` changes telemetry (Cloud Connect 2's R27).

import { BindingCorrupt, type BoundHost } from '../daemon/cloud/binding.js';
import {
  AGREEMENT_NUMBER,
  agreementText,
  effectiveMode,
  sayUserProblem,
  type ChannelFiles,
  type ChannelSettings,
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

/** `--cloud channels`'s words: the mode, then `user=<id>` and `agree`, each at most once. */
interface ChannelWords {
  readonly mode: ChannelMode;
  readonly user: string | undefined;
  readonly agree: boolean;
}

/** The words after `channels`, or undefined when they are not `off|watch|on [user=<id>] [agree]`. */
export function channelWords(args: readonly string[]): ChannelWords | undefined {
  const [first, ...rest] = args;
  const mode = MODES.find((each) => each === first);
  if (mode === undefined) return undefined;
  const users = rest.filter((arg) => arg.startsWith('user='));
  const agrees = rest.filter((arg) => arg === 'agree');
  if (users.length > 1 || agrees.length > 1 || users.length + agrees.length !== rest.length) return undefined;
  return { mode, user: users[0]?.slice('user='.length), agree: agrees.length === 1 };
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
  const agreement = needsAgreement(current, words.mode) ? await agreeAgain(ctx, io, host, user, words.agree) : current;
  if (typeof agreement === 'number') return agreement;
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
    current.agreement?.number !== AGREEMENT_NUMBER &&
    MODES.indexOf(mode) >= MODES.indexOf(current.mode)
  );
}

const INTERRUPTED = Symbol('interrupted');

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
  if (agree) return { agreement: { number: AGREEMENT_NUMBER, at: at(), how: 'flag' } };
  if (!ctx.input.isTerminal) return EXIT.usage;
  const line = await Promise.race([readAnswer(ctx.input, stop.signal), interrupted]);
  if (line === INTERRUPTED || aborted(stop.signal)) return EXIT.interrupted;
  if (line === undefined) return EXIT.failed;
  return { agreement: { number: AGREEMENT_NUMBER, at: at(), how: 'terminal' } };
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
  const older =
    agreement.number === AGREEMENT_NUMBER
      ? ''
      : `; not the current text ${String(AGREEMENT_NUMBER)}, so channels stay off`;
  return `${agreement.at}, text ${String(agreement.number)}, ${how}${older}`;
}

/**
 * `--cloud status`'s channel lines (R36): the mode, the agreement and the user `say` posts as — the stored one, else
 * the login name converted, as the daemon takes it.
 */
export async function channelLines(
  ctx: Ctx,
  channels: Pick<ChannelFiles, 'stored'>,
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
  ];
}

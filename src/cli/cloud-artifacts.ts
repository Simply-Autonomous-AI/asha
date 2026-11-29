// `asha --cloud artifacts on|off` and `--cloud status`'s two file-storage lines (Cloud Connect 4, the web plan
// cloud-connect-artifacts, "When file storage is on"; R3). `off` asks nothing. `on` with the current agreement stored
// turns the switch on; without it, it first asks the mint, with the host's own token, whether the stage allows file
// storage (the relay token's `artifacts`, and `channels`, which R1 makes it need), then prints the files text and takes
// Enter at a terminal or the word `agree` without one, and stores the agreement with the switch on.

import { BindingCorrupt, type BoundHost } from '../daemon/cloud/binding.js';
import {
  FILES_AGREEMENT_NUMBER,
  filesAgreementText,
  type ArtifactFiles,
  type ArtifactSettings,
  type FilesAgreement,
} from '../daemon/cloud/artifacts-settings.js';
import type { RequestRelayToken } from '../daemon/cloud/relay-api.js';
import { RelayFileCorrupt } from '../daemon/cloud/relay-settings.js';
import { EXIT } from '../shared/lines.js';
import { visible } from '../shared/visible.js';
import { askStage } from './cloud-channels.js';
import type { Ctx } from './commands.js';
import { readAnswer } from './interactive.js';

/** What `--cloud artifacts` needs beyond the CLI's context. */
export interface ArtifactIo {
  readonly store: { readonly read: () => Promise<BoundHost | undefined> };
  readonly artifacts: Pick<ArtifactFiles, 'stored' | 'write'>;
  readonly relayToken: RequestRelayToken;
}

/** `--cloud artifacts`'s words: `on [agree]` or `off`. */
interface ArtifactWords {
  readonly on: boolean;
  readonly agree: boolean;
}

/** The words after `artifacts`, or undefined when they are not `on [agree]` or `off`. */
export function artifactWords(args: readonly string[]): ArtifactWords | undefined {
  const [first, ...rest] = args;
  if (first === 'off' && rest.length === 0) return { on: false, agree: false };
  if (first !== 'on') return undefined;
  if (rest.length === 0) return { on: true, agree: false };
  return rest.length === 1 && rest[0] === 'agree' ? { on: true, agree: true } : undefined;
}

const NOT_BOUND = 'This server is not bound to a SimplyAutonomous.AI account. Run asha --login to bind it.\n';
const ON_LINE =
  'File storage is on for this server: files its agents return in relayed conversations are copied to the website for 7 days.\n';
const OFF_LINE = 'File storage is off for this server: no new file is copied to the website.\n';

/** `asha --cloud artifacts on [agree]` and `asha --cloud artifacts off` (R3). */
export async function setArtifacts(ctx: Ctx, io: ArtifactIo, words: ArtifactWords): Promise<number> {
  let host: BoundHost | undefined;
  let stored: ArtifactSettings | undefined;
  try {
    host = await io.store.read();
    if (host === undefined) {
      ctx.stderr(NOT_BOUND);
      return EXIT.failed;
    }
    stored = await io.artifacts.stored(host.binding.hostId);
  } catch (error) {
    if (!(error instanceof BindingCorrupt) && !(error instanceof RelayFileCorrupt)) throw error;
    ctx.stderr(`✗ ${visible(error.message)}\n`);
    return EXIT.failed;
  }
  const current: ArtifactSettings = stored ?? { hostId: host.binding.hostId, on: false, agreement: null };
  if (!words.on) {
    await io.artifacts.write({ ...current, on: false });
    ctx.stdout(OFF_LINE);
    return EXIT.ok;
  }
  let agreement: FilesAgreement | null = current.agreement;
  if (agreement?.number !== FILES_AGREEMENT_NUMBER) {
    const given = await agree(ctx, io, host, words.agree);
    if (typeof given === 'number') return given;
    agreement = given;
  }
  await io.artifacts.write({ ...current, on: true, agreement });
  ctx.stdout(ON_LINE);
  return EXIT.ok;
}

const INTERRUPTED = Symbol('interrupted');

/** Whether Ctrl-C has stopped the command: read anew after each wait. */
function aborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** The stage asked, the text shown and agreed to: the agreement, or the exit code that ends the command. */
async function agree(ctx: Ctx, io: ArtifactIo, host: BoundHost, word: boolean): Promise<FilesAgreement | number> {
  const stop = new AbortController();
  const interrupted = ctx.interrupt().then(() => {
    stop.abort();
    return INTERRUPTED;
  });
  const refusal = await askStage(ctx, io.relayToken, host, stop.signal, 'file storage', (grant) => {
    if (!grant.channels) return "this stage does not allow channels for this server's account";
    return grant.artifacts ? undefined : "this stage does not allow file storage for this server's account";
  });
  if (stop.signal.aborted) return EXIT.interrupted;
  if (refusal !== undefined) {
    ctx.stderr(`✗ ${visible(refusal)}, so nothing is changed\n`);
    return EXIT.failed;
  }
  ctx.stdout(`${filesAgreementText()}\n`);
  const at = (): string => new Date(ctx.now()).toISOString();
  if (word) return { number: FILES_AGREEMENT_NUMBER, at: at(), how: 'flag' };
  if (!ctx.input.isTerminal) return EXIT.usage;
  const line = await Promise.race([readAnswer(ctx.input, stop.signal), interrupted]);
  if (typeof line === 'symbol' || aborted(stop.signal)) return EXIT.interrupted;
  if (line?.trim() !== '') {
    ctx.stdout('Not agreed, so nothing is changed.\n');
    return EXIT.failed;
  }
  return { number: FILES_AGREEMENT_NUMBER, at: at(), how: 'terminal' };
}

/** `--cloud status`'s file-storage lines (R3): whether it is switched on, and the agreement's date and number. */
export async function artifactLines(artifacts: Pick<ArtifactFiles, 'stored'>, hostId: string): Promise<string[]> {
  const settings = await artifacts.stored(hostId);
  const agreement = settings?.agreement ?? null;
  const current = agreement?.number === FILES_AGREEMENT_NUMBER;
  let state = 'off (asha --cloud artifacts on turns it on)';
  if (settings?.on === true && current) state = 'on: returned files are copied to the website for 7 days';
  else if (settings?.on === true) state = 'off until agreed (asha --cloud artifacts on shows the current text)';
  let agreed = 'not agreed';
  if (agreement !== null) {
    const how = agreement.how === 'terminal' ? 'at the terminal' : 'with the word agree';
    const older = current ? '' : `; not the current text ${String(FILES_AGREEMENT_NUMBER)}, so file storage stays off`;
    agreed = `${agreement.at}, text ${String(agreement.number)}, ${how}${older}`;
  }
  return [`file storage:   ${state}`, `files agreed:   ${agreed}`];
}

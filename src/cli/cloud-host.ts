// `asha --cloud status`'s two readings of this machine (the web plan cloud-connect-wake-telemetry, R21 and R28; A16's
// Metrics clause, the owner's answer (a) to `web-a16-status-wording`, 2026-11-29: "Make the command print memory and
// loaded models"): the memory used and total, read from this machine now by the function the telemetry sampler uses
// (`machineMemory`, so the command and the Memory dial of the server's card on the website cannot disagree about what
// "used" means; the Metrics tab A16 named was removed, web b8a3758), and the models in use, asked of the running daemon
// (`GET /v1/models-in-use`: the models its agents need, not every model loaded, which a sample now names). Neither is
// read from a file, and the cloud is never contacted. Where the daemon cannot say, the
// line says why and names no model: never a stale or empty list as if it were a reading (PRINCIPLES §9, §11).

import { freemem, platform, totalmem } from 'node:os';

import { machineMemory, type MemoryFigures } from '../daemon/cloud/host-metrics.js';
import { ExecCommandRunner } from '../daemon/process/index.js';
import { BYTES_PER_GIB, ReadFailed } from '../daemon/resources/reader.js';
import { boundedSignal } from '../shared/abort.js';
import { harnessPaths } from '../shared/paths.js';
import { Routes, type ModelsInUseResponse } from '../shared/protocol.js';
import { findDaemon, type Ctx, type FoundDaemon } from './commands.js';

/**
 * The bound on the one request to the daemon: it answers from memory at once on a loopback port (the same as
 * `--resources`' and `--cancel-job`'s), so this is the slowest it can take before it is not answering.
 */
export const MODELS_ASK_MS = 10_000;
const OK = 200;
/** How much of a refusal's body its line quotes. */
const QUOTED = 200;
/** The figures are printed to two decimals, as the web plan's record compared them (379.55 GiB to 379.58 GiB). */
const GIB_DECIMALS = 2;

/** What the running daemon said of the models its agents use, or why it did not say. */
export type ModelsInUse =
  | { readonly kind: 'known'; readonly ids: readonly string[] }
  /** `problem`: the daemon should have answered and did not (the command exits 1); false when none is running. */
  | { readonly kind: 'unknown'; readonly why: string; readonly problem: boolean };

/** The two readings, each injected so a test scripts them. */
export interface StatusHost {
  /** The machine's memory now, as the telemetry sampler reads it; rejects with ReadFailed when it cannot be read. */
  readonly memory: () => Promise<MemoryFigures>;
  readonly modelsInUse: () => Promise<ModelsInUse>;
}

/** The production readings: this machine's memory, and the daemon `ctx`'s home runs. */
export function statusHost(ctx: Ctx): StatusHost {
  return {
    memory: machineMemory({
      platform: platform(),
      runner: new ExecCommandRunner(),
      os: { totalmem, freemem },
      now: () => performance.now(),
      logger: ctx.createLogger(harnessPaths(ctx.env)),
    }).read,
    modelsInUse: () => daemonModels(ctx, MODELS_ASK_MS),
  };
}

const NOT_RUNNING = 'the daemon is not running (asha --status reports whether it runs; asha --server starts it)';

/** The daemon was asked and did not answer with its models; the message is the line's words. */
class ModelsAskFailed extends Error {
  constructor(message: string, options?: { readonly cause: unknown }) {
    super(message, options);
    this.name = 'ModelsAskFailed';
  }
}

/** The signal that bounds the one request: aborted with a `TimeoutError` once `ms` have passed. */
export type AskTimeout = (ms: number) => AbortSignal;

/**
 * The models in use, asked of the running daemon within `askMs`, the bound's signal made by `timeout` (a test gives its
 * own). A daemon that is not running, or is stopping, is no problem and names nothing; one that could not be found,
 * refused, did not answer or answered what is no list is a problem, logged (`cli.cloud_status_models_failed`) and said,
 * and names nothing.
 */
export async function daemonModels(
  ctx: Ctx,
  askMs: number,
  timeout: AskTimeout = (ms) => boundedSignal(ms),
): Promise<ModelsInUse> {
  // warnStale: a daemon of another build may not have the route, and says so on stderr rather than as a bare 404.
  const found = await findDaemon(ctx, { warnStale: true, stopping: false });
  if (found.kind === 'absent') return { kind: 'unknown', why: NOT_RUNNING, problem: false };
  if (found.kind === 'stopping')
    return { kind: 'unknown', why: `the daemon is stopping (pid ${String(found.pid)})`, problem: false };
  if (found.kind !== 'running')
    return { kind: 'unknown', why: 'the daemon could not be asked (the reason is on stderr)', problem: true };
  try {
    return await askDaemon(ctx, found, askMs, timeout);
  } catch (error) {
    if (!(error instanceof ModelsAskFailed)) throw error;
    ctx.createLogger(harnessPaths(ctx.env)).error('cli.cloud_status_models_failed', { error });
    return { kind: 'unknown', why: error.message, problem: true };
  }
}

/** `GET /v1/models-in-use` with the control credential, bounded at `askMs`; throws ModelsAskFailed. */
async function askDaemon(ctx: Ctx, daemon: FoundDaemon, askMs: number, timeout: AskTimeout): Promise<ModelsInUse> {
  let status: number;
  let text: string;
  try {
    const response = await ctx.fetch(`http://127.0.0.1:${String(daemon.port)}${Routes.modelsInUse}`, {
      headers: { authorization: `Bearer ${daemon.credential}` },
      signal: timeout(askMs),
    });
    status = response.status;
    text = await response.text();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const why =
      error.name === 'TimeoutError'
        ? `the daemon did not answer within ${String(askMs)} ms`
        : `the daemon could not be reached: ${error.message}`;
    throw new ModelsAskFailed(why, { cause: error });
  }
  if (status !== OK) throw new ModelsAskFailed(`the daemon answered HTTP ${String(status)}: ${text.slice(0, QUOTED)}`);
  const ids = modelIds(text);
  if (ids === undefined) throw new ModelsAskFailed("the daemon's answer is not a list of model ids");
  return { kind: 'known', ids };
}

/** The ids of a `ModelsInUseResponse`'s text, or undefined when it is not one: JSON of `{models: [string, …]}`. */
function modelIds(text: string): readonly string[] | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const models: unknown =
    typeof body === 'object' && body !== null ? (body as Partial<ModelsInUseResponse>).models : undefined;
  if (!Array.isArray(models)) return undefined;
  const listed: unknown[] = models;
  const ids = listed.filter((model): model is string => typeof model === 'string');
  return ids.length === listed.length ? ids : undefined;
}

/** GiB to two decimals: `16.19`. */
function gib(bytes: number): string {
  return (bytes / BYTES_PER_GIB).toFixed(GIB_DECIMALS);
}

/** The memory line: used and total, or that the reading failed and why; a fault that is no failed reading is not caught. */
async function memoryLine(host: StatusHost): Promise<{ readonly line: string; readonly ok: boolean }> {
  try {
    const { usedBytes, totalBytes } = await host.memory();
    return { line: `memory:         ${gib(usedBytes)} GiB used of ${gib(totalBytes)} GiB`, ok: true };
  } catch (error) {
    if (!(error instanceof ReadFailed)) throw error;
    return { line: `memory:         could not be read: ${error.message}`, ok: false };
  }
}

/** The models line: the ids, `none`, or `unknown` and why. */
function modelsLine(models: ModelsInUse): string {
  if (models.kind === 'unknown') return `models in use:  unknown, ${models.why}`;
  return `models in use:  ${models.ids.length === 0 ? 'none' : models.ids.join(', ')}`;
}

/**
 * `--cloud status`'s two lines, `memory:` and `models in use:`, and whether both readings were taken (`ok`): a failed
 * memory reading, or a daemon that should have answered and did not, makes the command exit 1.
 */
export async function hostLines(host: StatusHost): Promise<{ readonly lines: string[]; readonly ok: boolean }> {
  const [memory, models] = await Promise.all([memoryLine(host), host.modelsInUse()]);
  return {
    lines: [memory.line, modelsLine(models)],
    ok: memory.ok && !(models.kind === 'unknown' && models.problem),
  };
}

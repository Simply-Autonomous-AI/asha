// The model servers on this machine that this daemon does not own, as the live session's telemetry sample names them
// beside its own `loaded` (the web plan cloud-connect-wake-telemetry R28 as amended 2026-12-07; the owner, on the
// Servers page's card reading GPU 100% beside "No models loaded": "I think it is just not reporting loaded models
// properly."). The GPU dial is the machine's, the loaded list this daemon's: a second asha daemon's llama-server, its
// pack's Python pipeline, or a model server of another program (the owner's own llama-server, Ollama, MLX) keeps the
// GPU busy while this daemon holds nothing, and the card now says so.
//
// One `ps` run lists every process's pid, parent, resident memory and command line; nothing of a process's memory or
// files is read. A process is a model server by its program's own name (argv[0]'s last segment), never by a word
// anywhere in its arguments (a shell wrapping a server carries the server's whole command line):
// - `llama-server`: named by its catalogue entry when its `--alias` is a catalogue id of this harness and its `--model`
//   lies in that entry's `sha256-<tree digest>/` folder, as every asha daemon on the machine serves one; otherwise
//   unknown (no file name or path is ever sent, as for `loaded`);
// - `ollama runner`: Ollama's process for one loaded model, unknown (its blobs are named by digest alone);
// - `mlx_lm.*` and `mlx_vlm.*`, as a console script or `python -m`: unknown;
// - a Python running an asha pack's `modules/<pack>/python/<env>/serve.py`: named by the pack's id, since which of its
//   rungs it holds is in that other daemon alone (its command line lists every rung it may load).
// A process this daemon started, at any depth below it, is its own and in `loaded` already. The scan runs at most once
// every 10 s however many sessions sample, is bounded at 2 s and 8,192 processes, sends at most 4 entries (the most
// memory first), and never fails a sample: a failure is no entry, logged once an hour for each reason.

import { displayNameOk, MODEL_ID } from '../../shared/loaded-names.js';
import { byCodeUnit } from '../../shared/order.js';
import type { CatalogueEntry } from '../definitions/index.js';
import type { Logger } from '../log.js';
import { treeDigest } from '../model-store/index.js';
import { CommandTimedOut, type CommandRunner } from '../process/index.js';
import { servedName } from './loaded-models.js';
import type { RelayClock } from './relay-socket.js';

/** The programs a model server of another program is told by, as the sample names them. */
const OTHER_PROGRAMS = ['llama-server', 'ollama', 'mlx', 'asha'] as const;
type OtherProgram = (typeof OTHER_PROGRAMS)[number];

/** One model server on this machine that this daemon does not own. */
export interface OtherModel {
  /** Its model's display name from this harness's catalogue, or the pack's id for a pack's pipeline; null unknown. */
  readonly name: string | null;
  readonly program: OtherProgram;
  /** Its resident memory now, GiB to one decimal. */
  readonly gib: number;
}

/** `ps` ships with macOS at this path; the daemon names it whole. */
export const PS = '/bin/ps';
/** Every process, wide lines unwrapped: pid, parent pid, resident KiB and the command line, no header. */
export const PS_ARGS: readonly string[] = ['-axww', '-o', 'pid=,ppid=,rss=,args='];
/** One scan, `ps` and the catalogue reads together, is bounded at 2 s. */
export const SCAN_TIMEOUT_MS = 2_000;
/** A scan is kept this long: sessions sampling every 15 s share one. */
export const SCAN_EVERY_MS = 10_000;
/** The most processes a scan reads; past them it reads none more and says so. */
export const MAX_PROCESSES = 8_192;
/** The most entries a sample's `others` holds. */
export const MAX_OTHERS = 4;
/** The most GiB an entry may say, as for `loaded`. */
const MAX_GIB = 4_096;
/** The deepest a process's parents are followed to this daemon. */
const MAX_DEPTH = 64;
const KIB_PER_GIB = 1_048_576;
/** An entry's GiB is to one decimal. */
const TENTHS = 10;
const HOUR_MS = 3_600_000;
const OTHER_KEYS = ['gib', 'name', 'program'];

type ScanReason = 'platform' | 'exit' | 'timeout' | 'too_many' | 'malformed' | 'catalogue';

/**
 * One line of `ps -o pid=,ppid=,rss=,args=`: three whole numbers, then the command line. Matches `  83729 83725
 * 21973264 llama-server --model x` (groups `83729`, `83725`, `21973264`, `llama-server --model x`); rejects `PID PPID
 * RSS ARGS` and `12 34 llama-server` (no rss).
 * https://regex101.com/?flavor=javascript&regex=%5E%5Cs*(%5Cd%2B)%5Cs%2B(%5Cd%2B)%5Cs%2B(%5Cd%2B)%5Cs%2B(%5CS.*)%24&testString=%20%2083729%2083725%2021973264%20llama-server%20--model%20x
 */
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*)$/;
/**
 * An MLX server or tool's program or module name. Matches `mlx_lm.server` and `mlx_vlm.generate`; rejects
 * `mlx_lm` and `mlx.server`.
 * https://regex101.com/?flavor=javascript&regex=%5Emlx_v%3Flm%5C.%5Ba-z_%5D%2B%24&testString=mlx_lm.server%0Amlx_vlm.generate%0Amlx_lm%0Amlx.server
 */
const MLX = /^mlx_v?lm\.[a-z_]+$/;
/**
 * An asha pack's pipeline script, its pack in group 1. Matches `/tmp/x/modules/image_generation/python/images/serve.py`
 * (group 1 `image_generation`); rejects `/tmp/modules/Image/python/images/serve.py` and `/tmp/modules/a/serve.py`.
 * https://regex101.com/?flavor=javascript&regex=%2Fmodules%2F(%5Ba-z0-9%5D%5Ba-z0-9._-%5D%7B0%2C127%7D)%2Fpython%2F%5Ba-z0-9%5D%5Ba-z0-9._-%5D*%2Fserve%5C.py%24&testString=%2Ftmp%2Fx%2Fmodules%2Fimage_generation%2Fpython%2Fimages%2Fserve.py
 */
const PACK_SERVER = /\/modules\/([a-z0-9][a-z0-9._-]{0,127})\/python\/[a-z0-9][a-z0-9._-]*\/serve\.py$/;
/**
 * A Python interpreter's program name. Matches `python3`, `Python`, `python3.14`; rejects `pythonista` and `ipython`.
 * https://regex101.com/?flavor=javascript&flags=i&regex=%5Epython%5B0-9.%5D*%24&testString=python3%0APython%0Apython3.14%0Apythonista
 */
const PYTHON = /^python[0-9.]*$/i;

/** One process of the table. */
export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly rssKiB: number;
  readonly args: string;
}

/** What a model server's command line says of it: its program, and for llama-server its alias and model path. */
export type ServerKind =
  | { readonly program: 'llama-server'; readonly alias: string | undefined; readonly model: string | undefined }
  | { readonly program: 'ollama' | 'mlx' }
  | { readonly program: 'asha'; readonly pack: string };

/** The value after the first of `flags` in `tokens`, or `--flag=value`'s value. */
function flagValue(tokens: readonly string[], flags: readonly string[]): string | undefined {
  const at = tokens.findIndex(
    (token) => flags.includes(token) || flags.some((flag) => flag.startsWith('--') && token.startsWith(`${flag}=`)),
  );
  const token = tokens[at];
  if (token === undefined) return undefined;
  return flags.includes(token) ? tokens[at + 1] : token.slice(token.indexOf('=') + 1);
}

/** What model server `args` (a command line as `ps` prints it) is, by its program's own name; undefined for none. */
export function serverKind(args: string): ServerKind | undefined {
  const tokens = args.split(' ').filter((token) => token !== '');
  const first = tokens[0] ?? '';
  const program = first.slice(first.lastIndexOf('/') + 1);
  if (program === 'llama-server')
    return {
      program,
      alias: flagValue(tokens, ['-a', '--alias']),
      model: flagValue(tokens, ['-m', '--model']),
    };
  if (program === 'ollama') return tokens[1] === 'runner' ? { program: 'ollama' } : undefined;
  if (MLX.test(program)) return { program: 'mlx' };
  if (!PYTHON.test(program)) return undefined;
  if (MLX.test(flagValue(tokens, ['-m']) ?? '')) return { program: 'mlx' };
  const pack = tokens.map((token) => PACK_SERVER.exec(token)?.[1]).find((each) => each !== undefined);
  return pack === undefined ? undefined : { program: 'asha', pack };
}

/** The process table from `ps`'s text: at most {@link MAX_PROCESSES} rows, and how many lines it could not read. */
export function readProcessTable(text: string): {
  readonly rows: readonly ProcessRow[];
  readonly malformed: number;
  readonly truncated: boolean;
} {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const matches = lines.slice(0, MAX_PROCESSES).map((line) => PS_LINE.exec(line));
  const rows = matches.flatMap((match): ProcessRow[] =>
    match === null
      ? []
      : [{ pid: Number(match[1]), ppid: Number(match[2]), rssKiB: Number(match[3]), args: match[4] ?? '' }],
  );
  return { rows, malformed: matches.length - rows.length, truncated: lines.length > MAX_PROCESSES };
}

/** Whether `pid` is `own` or below it, following each parent at most {@link MAX_DEPTH} times. */
function ownedBy(pid: number, own: number, parents: ReadonlyMap<number, number>, depth = 0): boolean {
  if (pid === own) return true;
  const parent = parents.get(pid);
  if (parent === undefined || parent <= 1 || depth >= MAX_DEPTH) return false;
  return ownedBy(parent, own, parents, depth + 1);
}

/** A resident size in KiB as GiB to one decimal. */
function gibOf(rssKiB: number): number {
  return Math.round((rssKiB / KIB_PER_GIB) * TENTHS) / TENTHS;
}

/** The entries in sending order: the most memory first, then by program and name, at most {@link MAX_OTHERS}. */
function ordered(models: readonly OtherModel[]): readonly OtherModel[] {
  return [...models]
    .sort(
      (a, b) =>
        b.gib - a.gib || a.program.localeCompare(b.program, 'en') || (a.name ?? '').localeCompare(b.name ?? '', 'en'),
    )
    .slice(0, MAX_OTHERS);
}

/** One `others` entry of its form: exactly its three keys, each of its type and bounds. */
function otherModelOk(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const entry = value as Readonly<Record<string, unknown>>;
  const keys = Object.keys(entry).sort(byCodeUnit);
  if (keys.length !== OTHER_KEYS.length || keys.some((key, at) => key !== OTHER_KEYS[at])) return false;
  const { name, program, gib } = entry;
  return (
    (name === null || (typeof name === 'string' && displayNameOk(name))) &&
    OTHER_PROGRAMS.some((each) => each === program) &&
    typeof gib === 'number' &&
    Number.isFinite(gib) &&
    gib >= 0 &&
    gib <= MAX_GIB
  );
}

/** A sample's `others` of its form: a list of at most {@link MAX_OTHERS} entries, each {@link otherModelOk}. */
export function othersListOk(value: unknown): boolean {
  return Array.isArray(value) && value.length <= MAX_OTHERS && value.every(otherModelOk);
}

/** A scan's failure: its own bound, or the runner's. */
class ScanFailed extends Error {
  constructor(
    readonly reason: ScanReason,
    cause?: unknown,
  ) {
    super(`the process table could not be read: ${reason}`, cause === undefined ? undefined : { cause });
    this.name = 'ScanFailed';
  }
}

export interface OtherModelsProps {
  readonly runner: CommandRunner;
  readonly platform: NodeJS.Platform;
  /** This daemon's own pid: every process below it is its own. */
  readonly ownPid: number;
  /** The catalogue entry `id` of this harness, or undefined where it has none. */
  readonly entry: (id: string) => Promise<CatalogueEntry | undefined>;
  /**
   * The ids of this harness's own packs: a pipeline is named by its pack only where the pack is one of them, so a folder
   * of another program's laid out as asha's never leaves the machine (the review's C1, 2026-12-07).
   */
  readonly packs: () => Iterable<string>;
  readonly clock: Pick<RelayClock, 'elapsed' | 'schedule'>;
  readonly logger: Logger;
}

/** The model servers this daemon does not own, read at most once every {@link SCAN_EVERY_MS}. */
export class OtherModels {
  private last: { readonly at: number; readonly models: readonly OtherModel[] } | undefined;
  private pending: Promise<readonly OtherModel[]> | undefined;
  private readonly logged = new Map<string, number>();

  constructor(private readonly props: OtherModelsProps) {}

  /** The entries now, from the last scan while it is under 10 s old. Never rejects: a failure is no entry, logged. */
  read(): Promise<readonly OtherModel[]> {
    const now = this.props.clock.elapsed();
    if (this.last !== undefined && now - this.last.at < SCAN_EVERY_MS) return Promise.resolve(this.last.models);
    this.pending ??= this.scanAndKeep();
    return this.pending;
  }

  /** One scan, kept as the last from when it ends. */
  private async scanAndKeep(): Promise<readonly OtherModel[]> {
    const models = await this.scan();
    this.last = { at: this.props.clock.elapsed(), models };
    this.pending = undefined;
    return models;
  }

  private async scan(): Promise<readonly OtherModel[]> {
    if (this.props.platform !== 'darwin') {
      this.unread('platform');
      return [];
    }
    let cancel: (() => void) | undefined;
    const bound = new Promise<never>((_resolve, reject) => {
      cancel = this.props.clock.schedule(() => {
        reject(new ScanFailed('timeout'));
      }, SCAN_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.scanned(), bound]);
    } catch (error) {
      this.unread(error instanceof ScanFailed ? error.reason : 'exit', error);
      return [];
    } finally {
      cancel?.();
    }
  }

  private async scanned(): Promise<readonly OtherModel[]> {
    let result: Awaited<ReturnType<CommandRunner['run']>>;
    try {
      result = await this.props.runner.run(PS, PS_ARGS, { timeoutMs: SCAN_TIMEOUT_MS });
    } catch (error) {
      throw new ScanFailed(error instanceof CommandTimedOut ? 'timeout' : 'exit', error);
    }
    // The exit status alone: stderr may hold anything, and is never logged.
    if (result.code !== 0) throw new ScanFailed('exit');
    const table = readProcessTable(result.stdout);
    if (table.malformed > 0) this.unread('malformed');
    if (table.truncated) this.unread('too_many');
    const parents = new Map(table.rows.map((row) => [row.pid, row.ppid]));
    const found = table.rows.flatMap((row) => {
      const kind = serverKind(row.args);
      if (kind === undefined || ownedBy(row.pid, this.props.ownPid, parents)) return [];
      return [{ kind, gib: Math.min(gibOf(row.rssKiB), MAX_GIB) }];
    });
    const models = await Promise.all(
      found.map(async ({ kind, gib }): Promise<OtherModel> => ({
        name: await this.nameOf(kind),
        program: kind.program,
        gib,
      })),
    );
    return ordered(models);
  }

  /** The model's display name where this harness can tell it without reading anything of the process; else null. */
  private async nameOf(kind: ServerKind): Promise<string | null> {
    if (kind.program === 'asha') return [...this.props.packs()].includes(kind.pack) ? kind.pack : null;
    if (kind.program !== 'llama-server') return null;
    const { alias, model } = kind;
    if (alias === undefined || model === undefined || !MODEL_ID.test(alias)) return null;
    let entry: CatalogueEntry | undefined;
    try {
      entry = await this.props.entry(alias);
    } catch (error) {
      this.unread('catalogue', error);
      return null;
    }
    if (entry === undefined || (entry.kind !== 'chat' && entry.kind !== 'embedding')) return null;
    return model.includes(`/sha256-${treeDigest(entry.files)}/`) ? servedName(entry.repo) : null;
  }

  /** Each reason logged as `cloud.others_unread` at most once an hour; `platform` a warning, the rest errors. */
  private unread(reason: ScanReason, error?: unknown): void {
    const now = this.props.clock.elapsed();
    const last = this.logged.get(reason);
    if (last !== undefined && now - last < HOUR_MS) return;
    this.logged.set(reason, now);
    if (reason === 'platform' || reason === 'too_many' || reason === 'malformed') {
      this.props.logger.warn('cloud.others_unread', { reason });
      return;
    }
    this.props.logger.error('cloud.others_unread', {
      reason,
      error: error ?? new Error(`the other model servers could not be read: ${reason}`),
    });
  }
}

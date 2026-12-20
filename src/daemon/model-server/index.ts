// Serving a cached model on the host. The contract is ModelServer; the one
// implementation is llama.cpp's `llama-server` (Metal on Apple Silicon — colima's
// Linux VM has no GPU, so inference never runs in a container). A PC build
// substitutes a CUDA build of the same server; the API it serves is the same.

import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';

import { CHAT_SLOTS, type ChatModelEntry, type Engine, type ServedEntry } from '../definitions/index.js';
import { EngineFailed, type EngineStore } from '../engine-store/index.js';
import { ensureHostTool } from '../host-tools/index.js';
import type { Logger } from '../log.js';
import {
  LogWriteFailed,
  WATCH_PID_LINE,
  isAlive,
  tail,
  type CommandRunner,
  type LaunchedProcess,
  type ProcessLauncher,
} from '../process/index.js';
import type { CachedModel } from '../model-store/index.js';
import { sealedFileUnfollowed } from '../jobs/folder.js';
import type { JobRecord } from '../jobs/record.js';
import type { Admission, AdmitRequest, HolderHandle } from '../resources/scheduler.js';
import { boundedSignal } from '../../shared/abort.js';
import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';

/**
 * The host-memory prompt cache of a chat model's llama-server, in MiB (`--cache-ram`): where a slot's prompt is
 * saved when another request takes the slot, and restored from. 8,192 is llama.cpp 0.5.0's default, kept
 * explicit (docs/plans/archive/prompt-prefix.md R9), as the owner chose on 2026-09-28 (decision `model-server-memory`, option (a)); 0 turns
 * the store off.
 */
export const CHAT_CACHE_RAM_MIB = 8_192;

/**
 * A chat model's prompt-cache arguments, each explicit so that LLAMA_ARG_CACHE_PROMPT, LLAMA_ARG_CACHE_RAM,
 * LLAMA_ARG_CACHE_IDLE_SLOTS or LLAMA_ARG_CACHE_REUSE in the user's environment cannot change caching (the
 * arguments win over the environment: evals/probes/prompt-prefix-2026-09-28, A5), and a llama.cpp upgrade
 * cannot silently change the slot-selection threshold (docs/plans/archive/prompt-prefix.md R9). Prefix reuse only:
 * `--cache-reuse 0`, because chunk reuse shifts KV computed under another agent's handle or another user's
 * memory into this prompt.
 */
const CHAT_CACHE_ARGS: readonly string[] = [
  '--cache-prompt',
  '--cache-ram',
  String(CHAT_CACHE_RAM_MIB),
  '--cache-idle-slots',
  '--cache-reuse',
  '0',
  '--slot-prompt-similarity',
  '0.10',
];

export interface ModelEndpoint {
  /** OpenAI-compatible base URL on host loopback, e.g. http://127.0.0.1:51305 */
  readonly baseUrl: string;
  /** The catalogue id, which is also the model name the server answers to. */
  readonly model: string;
  /**
   * The key the server requires: every call to it sends `Authorization: Bearer <apiKey>`.
   * Only the daemon holds it; it never reaches a container.
   */
  readonly apiKey: string;
}

/** One call's hold on a served model (docs/plans/archive/idle-shutdown.md R1, R2). */
export interface ModelLease {
  readonly endpoint: ModelEndpoint;
  /**
   * Which server this is, unique within its ModelServer: a model stopped and started again is a new server, with a new
   * number, even on the same port.
   */
  readonly server: number;
  /** Ends the hold; the model's idle time counts from its last release. A second call does nothing. */
  release(): void;
}

/**
 * How a lease may start its model. `evict: false` is a remote caller's (the web plan cloud-connect-inference, R40): a
 * model not already serving is started only if it fits without stopping any idle holder, else the lease is refused
 * ModelServerRefused. A model already serving is leased as any call leases it, with no admission.
 */
export interface LeaseOptions {
  readonly evict?: false;
}

/**
 * Serves models on the host's loopback. Every endpoint it returns requires its
 * `apiKey` on every route that reaches the model (docs/architecture/models.md#gateway
 * lists the routes llama-server leaves open).
 */
export interface ModelServer {
  /** Starts serving the model unless it is already served. */
  ensureServing(entry: ServedEntry, cached: CachedModel): Promise<ModelEndpoint>;
  /**
   * The model's endpoint for one call, its server started again if unloadIdle stopped it; held — never unloaded — until
   * `release` (idle-shutdown R2). Its start, when it needs one, is admitted as `options` says (LeaseOptions).
   */
  lease(entry: ServedEntry, cached: CachedModel, options?: LeaseOptions): Promise<ModelLease>;
  /**
   * A lease on `server` if it is still the model's server and ready; undefined if it is not. Never starts a server: for
   * work that only that server's state is worth (the prompt store, idle-shutdown R2).
   */
  holdServer(model: string, server: number): ModelLease | undefined;
  /**
   * Stops each model with no lease held whose last release — or, never leased, its readiness — is `idleMs` or more
   * ago, each logged `model_server.unloaded_idle` with `{model, idleMs}`; a later lease starts it again (idle-shutdown
   * R1). Resolves with the models stopped: one whose exit is not seen within its stop's bound is not, and is logged
   * `model_server.stop_failed` instead.
   */
  unloadIdle(idleMs: number): Promise<string[]>;
  /**
   * Stops every server this instance started, and starts none from the moment it begins: an `ensureServing`, or a
   * `lease` that must start its model, is then refused (ModelServerFailed), even one already waiting on its probe or
   * its key file — so no server outlives the daemon's stop, and no key file is written after its removal. Bounded: a
   * server whose exit is not seen STOP_KILL_MS after its SIGKILL is logged `model_server.stop_failed`, and the stop
   * goes on.
   */
  stopAll(): Promise<void>;
  /**
   * Stops each server no agent needs (docs/plans/archive/portal-demo-stop.md R3): every model this instance serves that
   * `inUse()` does not name, a server still starting awaited first, `inUse()` read again just before each is stopped.
   * Each is logged `model_server.stopped_idle`; a later ensureServing starts it again. Resolves with the models stopped:
   * one whose exit is not seen within its stop's bound is not, and is logged `model_server.stop_failed` instead.
   */
  stopIdle(inUse: () => ReadonlySet<string>): Promise<string[]>;
  /**
   * Stops one model's server now, to make room (docs/plans/archive/resource-scheduler.md R8): only a model that is served,
   * ready and holds no lease; logged `model_server.unloaded_now`. True once its exit is seen; false for any other model,
   * and for one whose exit is not seen within the stop's bound, 15,000 ms (R37), logged `model_server.stop_failed`.
   */
  unloadNow(model: string): Promise<boolean>;
  /**
   * The model, `job <id>/<path>`, that one of job `id`'s files is held as, from its start until its server has stopped;
   * undefined when none is: a discard of the job is refused while one is (resource-scheduler R30, R39).
   */
  servedRunFile(id: string): string | undefined;
  /** A run file served and leased, held in use until released (model-training-team R33). */
  leaseRunFile(run: RunFileRequest): Promise<ModelLease>;
  /**
   * Gives the server the scheduler that admits every launch, whoever asks for it (docs/plans/archive/resource-scheduler.md
   * R6), as the composition root builds it once the servers exist. Until it is given, every start is refused
   * (ModelServerFailed): nothing is launched unadmitted.
   */
  admitWith(admission: ModelAdmission): void;
  /**
   * Stops every model server a killed daemon of this home left running, found by this home's key file on its command
   * line, before this daemon starts any (docs/plans/archive/debt-paydown.md R12; debt D13). Resolves with how many ended.
   */
  reclaimOrphans(): Promise<number>;
  /**
   * This instance's key, from the moment it is made — before its file is written — or undefined until it is: the
   * daemon refuses an upload holding it (docs/plans/archive/portal.md R8b).
   */
  apiKeyMade(): string | undefined;
  /**
   * The catalogue models served and ready now, in the order their servers started (web plan
   * cloud-connect-wake-telemetry R28 as amended 2026-12-06: the server card shows every model a server hosts): one still
   * starting is not yet, one stopped or unloaded no longer is, and a job's run file (`job <id>/<path>`, a path) never is.
   */
  loaded(): readonly ServedEntry[];
}

/** What admits a model server's launch (resource-scheduler R6), and the start time its holder keeps (R3, R37). */
export interface ModelAdmission {
  readonly admit: (request: AdmitRequest) => Promise<Admission>;
  /** A pid's start time (`ps -o lstart=`): `psIdentity` in production. */
  readonly startedAtOf: (pid: number) => Promise<string>;
}

/** The model server could not be started. Carries the tail of its log. */
/** A run file to serve (resource-scheduler R39): the job's record, the file's recorded path, digest and size, its base. */
export interface RunFileRequest {
  readonly job: JobRecord;
  /** `ASHA_HOME/jobs/<channel>/<id>/out`, the job's sealed output (R35). */
  readonly sealed: string;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  /** The catalogue entry the request names as its base: its engine, window, bounds and peak serve the file. */
  readonly base: ChatModelEntry;
  /** The GiB the request declares: its base's `serve.residentPeakGiB`, or refused. */
  readonly declaredGiB: number;
}

/** A run file refused before anything starts (R39): `invalid_arguments`, naming the field. */
export class RunFileInvalid extends Error {
  readonly reason = 'invalid_arguments';
  constructor(
    readonly field: string,
    readonly detail: string,
  ) {
    super(`${field}: ${detail}`);
    this.name = 'RunFileInvalid';
  }
}

/** A run file's alias and log name (model-training-team R33): `run-<job id>-<its sha256's first 16 characters>`. */
function runFileAlias(run: RunFileRequest): string {
  return `run-${run.job.id}-${run.sha256.slice(0, RUN_ALIAS_SHA_CHARS)}`;
}
const RUN_ALIAS_SHA_CHARS = 16;

/** R39's checks, then the entry and cached folder ensureServing is given: the base entry under the run file's name. */
async function runFileServing(run: RunFileRequest): Promise<{ served: ChatModelEntry; cached: CachedModel }> {
  const { job } = run;
  if (job.state !== 'succeeded' || job.discarded)
    throw new RunFileInvalid(
      'job',
      `job ${job.id} is ${job.discarded ? 'discarded' : job.state}, not succeeded and kept`,
    );
  const output = (job.outputs ?? []).find((o) => o.path === run.path);
  if (output === undefined) throw new RunFileInvalid('path', `"${run.path}" is not one of job ${job.id}'s outputs`);
  if (output.sha256 !== run.sha256)
    throw new RunFileInvalid(
      'sha256',
      `is not ${run.path}'s, which job ${job.id}'s outputs record as ${output.sha256}`,
    );
  if (output.size !== run.size)
    throw new RunFileInvalid(
      'size',
      `${String(run.size)} is not ${run.path}'s, which job ${job.id}'s outputs record as ${String(output.size)}`,
    );
  const peak = run.base.serve.residentPeakGiB;
  if (run.declaredGiB !== peak)
    throw new RunFileInvalid(
      'peakGiB',
      `${String(run.declaredGiB)} is not ${run.base.id}'s serve.residentPeakGiB, ${String(peak)}`,
    );
  const weightsPath = await sealedFileUnfollowed(run.sealed, run.path);
  // The base's own files are not this file's: no projector is served beside it.
  const base = Object.fromEntries(Object.entries(run.base).filter(([key]) => key !== 'mmproj')) as ChatModelEntry;
  return {
    served: { ...base, id: `job ${job.id}/${run.path}` },
    cached: { dir: run.sealed, weightsPath, status: 'cached' },
  };
}

export class ModelServerFailed extends Error {
  constructor(
    readonly model: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`serving ${model} failed: ${detail}`, options);
    this.name = 'ModelServerFailed';
  }
}

/**
 * The scheduler refused the model's start (docs/plans/archive/resource-scheduler.md R6, R7): nothing was launched. A failed
 * start to every reader that knows only ModelServerFailed; its message is R7's detail, whole, for R9's and R10's
 * `insufficient_resources`.
 */
export class ModelServerRefused extends ModelServerFailed {
  readonly detail: string;
  constructor(model: string, detail: string) {
    super(model, detail);
    this.message = detail;
    this.name = 'ModelServerRefused';
    this.detail = detail;
  }
}

export interface LlamaCppServerProps {
  readonly runner: CommandRunner;
  readonly launcher: ProcessLauncher;
  readonly logger: Logger;
  readonly fetch: typeof fetch;
  /** Each server's output goes to <logDir>/model-server-<id>.log. */
  readonly logDir: string;
  /** Bound on launch → healthy. */
  readonly readyTimeoutMs: number;
  /**
   * Where the API key is written (mode 0600, by create-and-rename) for
   * `--api-key-file`: `<home>/model-server.key`. A fresh key is generated for
   * each instance (each daemon start) and the file is removed by stopAll.
   */
  readonly keyFile: string;
  /** Writes the key file, mode 0600 (writePrivateFile in production); injected so a test can hold the write. */
  readonly writeKeyFile: (path: string, content: string) => Promise<void>;
  /** The processes the orphan sweep signals and watches (reclaimOrphans): the real ones, or a test's table and clock. */
  readonly orphans: OrphanSweepProps;
  /** The clock a model's idle time is measured on (idle-shutdown R1): Date.now in production. */
  readonly now: () => number;
  /**
   * How an entry's own engine is served (docs/plans/archive/model-builds.md R11). Absent, and not given since by
   * serveEngines: this server serves Homebrew's llama.cpp alone, and an entry naming an engine is refused (the dated
   * tools that serve stock entries only).
   */
  readonly engines?: EngineServing;
}

/**
 * What a server needs to start an engine's llama-server (model-builds R11; the lead's implementation call,
 * 2026-11-26): the store that locates its binary at every start, the engine files by id, the launcher that passes on
 * none of the daemon's environment, the two variables given beside PATH, and this home's engines folder, which the
 * orphan sweep matches.
 */
export interface EngineServing {
  readonly store: Pick<EngineStore, 'locate'>;
  /** The engine file of an id (Definitions.engines in production); throws for an id the tree does not hold. */
  readonly find: (id: string) => Promise<Engine>;
  /** A launcher made with `inheritEnv: false`. */
  readonly launcher: ProcessLauncher;
  /** The user's home and the daemon's TMPDIR. */
  readonly env: { readonly HOME: string; readonly TMPDIR: string };
  /** `ASHA_HOME/engines`, absolute. */
  readonly dir: string;
}

/** An engine server's PATH: the system's own folders, nothing the user's shell adds (R11). */
const ENGINE_PATH = '/usr/bin:/bin';

/** What reclaimOrphans acts through: `process.kill`, `isAlive`, a sleep and a clock in production. */
export interface OrphanSweepProps {
  readonly signal: (pid: number, signal: NodeJS.Signals) => void;
  readonly isAlive: (pid: number) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

/** The real processes and clock: process.kill, the zero-signal liveness check of the pid locks, timers. */
export const realOrphanSweep: OrphanSweepProps = {
  signal: (pid, signal) => {
    process.kill(pid, signal);
  },
  isAlive,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
};

/** The process listing the sweep reads, every command line whole (probe P4: 22–24 ms for 830 processes). */
const PS_ARGS = ['-axww', '-o', 'pid=,ppid=,command='] as const;
/** Bound on that listing. */
const PS_TIMEOUT_MS = 2_000;
/** An orphan's SIGTERM grace: its daemon is dead, so no call in flight is worth finishing (stopAll's is 10 s). */
const ORPHAN_TERM_MS = 3_000;
/** After SIGKILL, how long the sweep waits before it logs a survivor and goes on. */
const ORPHAN_KILL_MS = 1_000;
/** How often the sweep checks whether a signalled orphan has ended. */
const ORPHAN_POLL_MS = 100;

/**
 * The pids, from `ps -axww -o pid=,ppid=,command=`, of the llama-server processes whose command names `keyFile` as
 * its `--api-key-file`: the command's first word has the basename llama-server, or it is an engine's server under
 * `enginesDir` (isEngineServer, model-builds R11), and it holds ` --api-key-file <keyFile>` followed by a space or the
 * end of the line. A line that is not `pid ppid command` throws.
 */
function orphanPids(table: string, keyFile: string, enginesDir: string | undefined): number[] {
  const flag = ` --api-key-file ${keyFile}`;
  const pids: number[] = [];
  for (const line of table.split('\n')) {
    if (line.trim() === '') continue;
    // The command is read by slicing past the matched "pid ppid " prefix, not by a trailing `(.*)$` capture group,
    // so the pattern never pairs a `\s+` quantifier against the `.` it overlaps with (sonarjs/super-linear-regex).
    const head = /^\s*(\d+)\s+(\d+)\s+/.exec(line);
    if (head === null)
      throw new Error(`ps printed a line that is not "pid ppid command": ${JSON.stringify(line.slice(0, 200))}`);
    const command = line.slice(head[0].length);
    if (
      basename(present(command.split(' ')[0], "command.split(' ')[0]")) !== 'llama-server' &&
      !isEngineServer(command, enginesDir)
    )
      continue;
    const at = command.indexOf(flag);
    if (at < 0) continue;
    const next = command[at + flag.length];
    if (next === undefined || next === ' ') pids.push(Number(head[1]));
  }
  return pids;
}

/**
 * Whether `command` is an engine's llama-server of this home (model-builds R11): it begins with `enginesDir` and a
 * `/`, and its text up to its first ` --model ` ends `/bin/llama-server` — read so, since a home's path may hold a
 * space, which splitting the command at its first space would cut.
 */
function isEngineServer(command: string, enginesDir: string | undefined): boolean {
  if (enginesDir === undefined || !command.startsWith(`${enginesDir}/`)) return false;
  const at = command.indexOf(' --model ');
  return at >= 0 && command.slice(0, at).endsWith('/bin/llama-server');
}

/** `ps`'s own listing, bounded by PS_TIMEOUT_MS; a non-zero exit throws (reclaimOrphans's two reads of it). */
async function listProcesses(runner: CommandRunner): Promise<string> {
  const listed = await runner.run('ps', PS_ARGS, { timeoutMs: PS_TIMEOUT_MS });
  if (listed.code !== 0)
    throw new Error(`ps ${PS_ARGS.join(' ')} exited ${String(listed.code)}: ${listed.stderr.trim()}`);
  return listed.stdout;
}

interface Serving {
  /** The entry it serves: what {@link LlamaCppServer.loaded} names. */
  readonly entry: ServedEntry;
  readonly process: LaunchedProcess;
  readonly ready: Promise<ModelEndpoint>;
  /** Its number (ModelLease.server). */
  readonly server: number;
  /** Its endpoint once it is ready; undefined until then. */
  endpoint: ModelEndpoint | undefined;
  /** The calls holding it now (lease): it is never unloaded or stopped idle while one is (idle-shutdown R1). */
  holds: number;
  /** When its last hold was released, or, never held, when it became ready; undefined until it is ready. */
  lastUsed: number | undefined;
  /** llama-server's own pid, once its watch has named it; undefined until then. */
  pid: number | undefined;
  /** Its admission (resource-scheduler R6): in use while held or starting, released once its exit is seen (R37). */
  readonly holder: HolderHandle;
}

// build 8130: "main: server is listening on http://127.0.0.1:N - starting the main loop";
// 0.5.0 (Homebrew, 2026-09-27): "… I srv  llama_server: listening on http://127.0.0.1:N".
const LISTENING = /\blistening on (http:\/\/127\.0\.0\.1:\d+)/;
const HEALTH_POLL_MS = 250;
const HEALTH_REQUEST_TIMEOUT_MS = 2_000;
const STOP_GRACE_MS = 10_000;
/**
 * After a stop's SIGKILL, how long it waits for the exit before it logs the server as not stopped and goes on (§11:
 * every wait bounded; R2-DESIGN-013). The wait is for the kernel's SIGKILL of the watch's group and the close of the
 * server's log file after its last write, which take milliseconds: only a stop that will not end reaches it.
 */
const STOP_KILL_MS = 5_000;

/**
 * A run model's server's arguments after the harness's own (docs/plans/archive/model-training-team.md R37), in this order,
 * each read in `llama-server --help` at 0.5.0 and 0.7.0 on 2026-11-25: one slot of the base entry's context, no prompt
 * cache, no prefill, a pure content parser, and a sampler chain of top_k 1 alone, so that a reply depends on its own
 * request alone.
 */
function measurementArgs(contextSize: number): string[] {
  return [
    '--parallel',
    '1',
    '--ctx-size',
    String(contextSize),
    '--jinja',
    '--skip-chat-parsing',
    '--no-prefill-assistant',
    '--no-cache-prompt',
    '--cache-ram',
    '0',
    '--no-cache-idle-slots',
    '--cache-reuse',
    '0',
    '--slot-prompt-similarity',
    '0',
    '--no-context-shift',
    '--cache-type-k',
    'f16',
    '--cache-type-v',
    'f16',
    '--samplers',
    'top_k',
    '--top-k',
    '1',
    '--temp',
    '0',
    '--seed',
    '1',
    '--repeat-penalty',
    '1',
    '--presence-penalty',
    '0',
    '--frequency-penalty',
    '0',
    '--dry-multiplier',
    '0',
    '--xtc-probability',
    '0',
    '--typical',
    '1',
    '--top-nsigma',
    '-1',
    '--mirostat',
    '0',
  ];
}

/** A run model's server's whole argument list: the harness's own, then R37's list in place of everything else. */
function runFileArgs(entry: ServedEntry, cached: CachedModel, keyFile: string, alias: string): string[] {
  const common = ['--model', cached.weightsPath, '--alias', alias, '--host', '127.0.0.1', '--port', '0'];
  return [...common, '--api-key-file', keyFile, ...measurementArgs(entry.serve.contextSize)];
}

/** `--parallel` and the whole pool `--ctx-size`: `slots` slots of `contextSize` each (D17, R261). */
const chatSlotArgs = (slots: number, contextSize: number): string[] => [
  '--parallel',
  String(slots),
  '--ctx-size',
  String(slots * contextSize),
];

/**
 * A server's arguments (ensureServing's): the harness's own for the entry's kind, a projector's, and for an engine's
 * server (`engineArgs`, the entry's serve.args) `--offline --no-ui` and those (model-builds R11, R12).
 */
function serverArgs(
  entry: ServedEntry,
  cached: CachedModel,
  keyFile: string,
  engineArgs: readonly string[] | undefined,
  alias: string,
): string[] {
  return [
    '--model',
    cached.weightsPath,
    '--alias',
    alias,
    '--host',
    '127.0.0.1',
    '--port',
    '0',
    // A chat model: CHAT_SLOTS slots, each with the catalogue's context — llama.cpp sizes the KV cache per slot
    // (kv_unified false) when --parallel is given. Without it (0.5.0: 4 auto slots over one unified pool of
    // --ctx-size) concurrent turns shared 8,192 tokens, and four 2,127-token turns all failed with HTTP 500
    // "Context size has been exceeded" (measured 2026-09-27, debt D17; resident memory 6.2 → 9.8 GB for
    // qwen3-8b-q4_k_m). An embedding model keeps one context of contextSize.
    ...(entry.kind === 'chat'
      ? chatSlotArgs(entry.serve.slots ?? CHAT_SLOTS, entry.serve.contextSize)
      : ['--ctx-size', String(entry.serve.contextSize)]),
    // Every route that reaches the model requires the key; /health stays open, for the readiness poll.
    '--api-key-file',
    keyFile,
    // A chat model needs its chat template for tool calls, and the prefill that forced tool calls rely on
    // (the gateway's toolCallStart), set here because LLAMA_ARG_PREFILL_ASSISTANT in the user's environment
    // could turn the default off. An embedding model is served for /v1/embeddings only, pooled as its model
    // card says, with a batch as big as its context.
    ...(entry.kind === 'chat'
      ? ['--jinja', '--prefill-assistant', ...CHAT_CACHE_ARGS]
      : ['--embeddings', '--pooling', entry.serve.pooling, '--ubatch-size', String(entry.serve.contextSize)]),
    // A chat entry with a projector serves images with it (docs/plans/archive/nonneural-3d-modeler.md R9): the cap halves anything
    // larger than a 512×512 preview, which is 256 tokens by the encoder's geometry.
    ...(entry.kind === 'chat' && entry.mmproj !== undefined
      ? ['--mmproj', join(cached.dir, entry.mmproj), '--image-max-tokens', '512']
      : []),
    // An engine's server fetches nothing and serves no web page, then takes the entry's own load flags (R11, R12).
    ...(engineArgs === undefined ? [] : ['--offline', '--no-ui', ...engineArgs]),
  ];
}

export class LlamaCppServer implements ModelServer {
  private readonly serving = new Map<string, Serving>();
  /** Each model's start under way, by entry id, from its admission until it is ready or has failed (R6). */
  private readonly startsInProgress = new Map<
    string,
    { readonly start: Promise<ModelEndpoint>; /** Whether its admission may evict. */ readonly evict: boolean }
  >();
  /** Each run file's name → its alias and log name, `run-<job id>-<16 hex>` (resource-scheduler R39; model-training R33). */
  private readonly runAliases = new Map<string, string>();
  /** What admits each launch (R6), from admitWith; undefined until then, when every start is refused. */
  private admission: ModelAdmission | undefined;
  /** The servers launched so far: the last one's number (ModelLease.server). */
  private launches = 0;
  /** The servers a stop was sent to, by process: an exit of one of these, however late, is not a warning. */
  private readonly asked = new WeakSet<LaunchedProcess>();
  /** The stops under way, each bounded, by the process it stops: stopAll waits for them too. */
  private readonly stopping = new Map<LaunchedProcess, Promise<boolean>>();
  /** The key, once written to keyFile; one per instance, shared by every server it starts. */
  private key: Promise<string> | undefined;
  /** The key from the moment it is made, before its file is written (portal R8b); undefined again if the write fails. */
  private made: string | undefined;
  /** Set as stopAll begins: from then no server starts (the cleanup review's R2-DESIGN-010). */
  private stopped = false;

  /** How an entry's engine is served: the props' own, or those serveEngines was given (model-builds R11). */
  private engines: EngineServing | undefined;

  constructor(private readonly props: LlamaCppServerProps) {
    this.engines = props.engines;
  }

  /**
   * Gives the server its engines once, after it is made: the daemon's start, where the definitions that hold the
   * engine files exist (the lead's implementation call of 2026-11-26, model-builds R11's wiring (b)). A second call, or
   * one to a server made with `engines`, throws.
   */
  serveEngines(serving: EngineServing): void {
    if (this.engines !== undefined) throw new Error('the model server was given its engines already');
    this.engines = serving;
  }

  /**
   * 32 bytes from the CSPRNG, hex-encoded, written to keyFile on first use. Never on a command line,
   * where `ps` would show it.
   */
  private apiKey(): Promise<string> {
    this.key ??= (async () => {
      const key = randomBytes(32).toString('hex');
      // Recorded before the file exists: no upload that starts after the key file is written goes unchecked against it.
      this.made = key;
      await this.props.writeKeyFile(this.props.keyFile, `${key}\n`);
      return key;
    })().catch((error: unknown) => {
      this.key = undefined;
      this.made = undefined;
      throw error;
    });
    return this.key;
  }

  apiKeyMade(): string | undefined {
    return this.made;
  }

  loaded(): readonly ServedEntry[] {
    return [...this.serving.values()]
      .filter((each) => each.endpoint !== undefined && !this.runAliases.has(each.entry.id))
      .map((each) => each.entry);
  }

  async reclaimOrphans(): Promise<number> {
    const { keyFile } = this.props;
    // A relative path would name every home given the same relative ASHA_HOME (R13): the sweep must name one.
    if (!isAbsolute(keyFile)) throw new Error(`the model server key file ${keyFile} is not an absolute path`);
    const stdout = await listProcesses(this.props.runner);
    const ended = await this.signalOrphans(orphanPids(stdout, keyFile, this.engines?.dir), keyFile);
    // The dead daemon's key: this instance writes its own.
    await rm(keyFile, { force: true });
    return ended;
  }

  /**
   * reclaimOrphans's escalation, pulled out to keep that method's own flow short: `pids` (named by `keyFile`) are
   * sent SIGTERM; whichever are still alive after ORPHAN_TERM_MS, and still named by `keyFile` on a fresh listing
   * (R12: never SIGKILL a pid that has since been taken by another process), are sent SIGKILL; each survivor past
   * SIGKILL is logged and left running. Returns how many ended.
   */
  private async signalOrphans(pids: readonly number[], keyFile: string): Promise<number> {
    const { signal, isAlive, sleep, now } = this.props.orphans;
    const left = new Map<number, NodeJS.Signals>();
    const started = now();
    let ended = 0;
    for (const pid of pids) left.set(pid, 'SIGTERM');
    if (left.size === 0) return ended;
    /**
     * Signals each orphan still left. One already gone (ESRCH) is seen ended by the next poll; one this user may not
     * signal (EPERM: another user's process) is logged as surviving and left alone, and the start goes on (R12's reason
     * for not refusing the start); any other failure throws.
     */
    const send = (sig: NodeJS.Signals): void => {
      for (const pid of [...left.keys()]) {
        try {
          signal(pid, sig);
          left.set(pid, sig);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ESRCH') continue;
          if (code !== 'EPERM') throw error;
          left.delete(pid);
          this.props.logger.error('model_server.orphan_survived', { pid, error });
        }
      }
    };
    /** Polls until every orphan has ended or `ms` have passed, logging each as it ends. */
    const waitFor = async (ms: number): Promise<void> => {
      const until = now() + ms;
      while (left.size > 0 && now() < until) {
        await sleep(ORPHAN_POLL_MS);
        for (const [pid, last] of left) {
          if (isAlive(pid)) continue;
          left.delete(pid);
          ended += 1;
          this.props.logger.warn('model_server.orphan_stopped', { pid, signal: last, ms: now() - started });
        }
      }
    };
    send('SIGTERM');
    await waitFor(ORPHAN_TERM_MS);
    if (left.size > 0) {
      // Listed again before SIGKILL: a pid that ended since the last poll and was taken by another process is not this
      // home's server any more, and is never sent SIGKILL (R12: no process it did not select).
      const stdout = await listProcesses(this.props.runner);
      const still = new Set(orphanPids(stdout, keyFile, this.engines?.dir));
      for (const [pid, last] of [...left]) {
        if (still.has(pid)) continue;
        left.delete(pid);
        ended += 1;
        this.props.logger.warn('model_server.orphan_stopped', { pid, signal: last, ms: now() - started });
      }
      if (left.size > 0) {
        send('SIGKILL');
        await waitFor(ORPHAN_KILL_MS);
      }
    }
    // A process that outlives SIGKILL wastes memory; refusing every start for it would cost more (R12).
    for (const pid of left.keys())
      this.props.logger.error('model_server.orphan_survived', {
        pid,
        error: new Error(`llama-server pid ${String(pid)} still alive after SIGKILL`),
      });
    return ended;
  }

  async ensureServing(entry: ServedEntry, cached: CachedModel, options: LeaseOptions = {}): Promise<ModelEndpoint> {
    const existing = this.serving.get(entry.id);
    if (existing) return existing.ready;
    // One start per model at a time (R6; the short review's R1-SEMANTIC-002): a second caller waits for the first's
    // admission and launch and shares its server, never asking for the same memory again and being refused it.
    // The start is admitted as whichever caller asked first says (cloud-connect-inference R40): a remote caller
    // (`evict: false`) joining an agent's start shares it, evictions and all, since the agent asked first. An agent
    // joining a remote caller's start shares it too; but when that start is refused, the agent's own is asked for
    // again, evictions allowed, so a remote caller asking first never costs an agent the start it would have had.
    // The first caller's `finally` below has removed the refused start by the time a joiner's catch runs: it awaited
    // the start before any joiner could, so its reaction runs first.
    const evict = options.evict !== false;
    const inProgress = this.startsInProgress.get(entry.id);
    if (inProgress !== undefined) {
      if (inProgress.evict || !evict) return inProgress.start;
      try {
        return await inProgress.start;
      } catch (error) {
        if (!(error instanceof ModelServerRefused)) throw error;
      }
      return this.ensureServing(entry, cached, options);
    }
    const start = this.startServing(entry, cached, evict);
    this.startsInProgress.set(entry.id, { start, evict });
    try {
      return await start;
    } finally {
      this.startsInProgress.delete(entry.id);
    }
  }

  /**
   * A run's own file served in place of a catalogue model's (resource-scheduler R39): one `.gguf` of a succeeded,
   * undiscarded job's sealed output, held as the model `job <id>/<path>` at its base entry's peak, which `declaredGiB`
   * must equal. Started on the file's path inside the sealed `out/`, reached through no link, only when `sha256` and
   * `size` equal that path's entry in the job's `outputs`; the file is not hashed again (R35). From there it is
   * {@link ensureServing}'s, by the base entry's engine, window and bounds: admitted, refused, leased, evicted and
   * started again as any model is. A refusal before any start is thrown RunFileInvalid, naming the field.
   */
  async ensureServingRunFile(run: RunFileRequest): Promise<ModelEndpoint> {
    const { served, cached } = await runFileServing(run);
    this.runAliases.set(served.id, runFileAlias(run));
    return this.ensureServing(served, cached);
  }

  servedRunFile(id: string): string | undefined {
    const prefix = `job ${id}/`;
    return [...this.serving.keys(), ...this.startsInProgress.keys()].find((name) => name.startsWith(prefix));
  }

  /**
   * A run file served as {@link ensureServingRunFile} serves it, and a lease on it, held in use until released, so no
   * eviction stops it (model-training-team R33: the route holds it from its answer until its DELETE).
   */
  async leaseRunFile(run: RunFileRequest): Promise<ModelLease> {
    const { served, cached } = await runFileServing(run);
    this.runAliases.set(served.id, runFileAlias(run));
    await this.ensureServing(served, cached);
    return this.lease(served, cached);
  }

  /** One start of `entry`'s server, as {@link ensureServing} gives it; called only from there, one at a time per id. */
  private async startServing(entry: ServedEntry, cached: CachedModel, evict: boolean): Promise<ModelEndpoint> {
    // Checked before each step that would outlive a stop begun meanwhile: the probe or Homebrew's install, the key
    // file's write, the launch (a launch awaited a model's download meanwhile; the cleanup review's R2-DESIGN-010).
    this.refuseIfStopped(entry);
    // An engine's binary is located at every start, never Homebrew's probed or installed for it (model-builds R11).
    // Awaited only for an entry with an engine: a stock start takes no extra turn before its probe.
    const engine = entry.kind === 'chat' && entry.engine !== undefined ? await this.engineOf(entry) : undefined;
    if (engine === undefined)
      await ensureHostTool(this.props.runner, this.props.logger, {
        binary: 'llama-server',
        probeArgs: ['--version'],
        formula: 'llama.cpp',
      });
    this.refuseIfStopped(entry);
    const apiKey = await this.apiKey();
    // Re-check: a concurrent caller may have launched it while we probed.
    const raced = this.serving.get(entry.id);
    if (raced) return raced.ready;
    this.refuseIfStopped(entry);
    const holder = await this.admitStart(entry, evict);
    // Re-checked at the same depth as a concurrent caller's launch: one that launched it meanwhile is answered.
    const racedAdmitted = this.serving.get(entry.id);
    if (racedAdmitted !== undefined || this.stopped) holder.release();
    if (racedAdmitted !== undefined) return racedAdmitted.ready;
    this.refuseIfStopped(entry);

    // A run file's alias names its log too, a name safe for a file; a catalogue model's is its id (R39).
    const runAlias = this.runAliases.get(entry.id);
    const alias = runAlias ?? entry.id;
    const logFile = join(
      this.props.logDir,
      runAlias === undefined ? `model-server-${entry.id}.log` : `${runAlias}.log`,
    );
    // Assigned synchronously, inside the Promise constructor, below — before the launcher is even called, so
    // `announce` is never undefined by the time onLine could call it.
    let announce: ((baseUrl: string) => void) | undefined;
    const announced = new Promise<string>((resolve) => {
      announce = resolve;
    });
    // The watch's first line names llama-server's own pid (idle-shutdown R5); assigned synchronously, as `announce` is.
    let name: ((pid: number) => void) | undefined;
    const named = new Promise<number>((resolve) => {
      name = resolve;
    });
    const launcher = engine === undefined ? this.props.launcher : engine.serving.launcher;
    const child = this.launchHeld(holder, () =>
      launcher.launch(
        engine === undefined ? 'llama-server' : engine.binary,
        runAlias === undefined
          ? serverArgs(entry, cached, this.props.keyFile, engine?.args, alias)
          : runFileArgs(entry, cached, this.props.keyFile, alias),
        {
          // LLAMA_API_KEY in the user's environment would add a second key the server accepts (llama.cpp
          // 0.5.0, checked 2026-09-27); set empty, it adds none. An engine's server is given exactly three variables,
          // through a launcher that passes on nothing else of the daemon's environment (R11).
          env:
            engine === undefined
              ? { LLAMA_API_KEY: '' }
              : { PATH: ENGINE_PATH, HOME: engine.serving.env.HOME, TMPDIR: engine.serving.env.TMPDIR },
          // A run model's server takes no LLAMA_ARG_* variable: neither a default nor the user's environment decides
          // anything of a measurement (model-training-team R37). An engine's server is given none already.
          ...(runAlias === undefined ? {} : { removeEnvPrefixes: ['LLAMA_ARG_'] }),
          // A daemon that dies takes its model servers with it, whatever killed it (docs/plans/archive/idle-shutdown.md R5).
          dieWithParent: true,
          logFile,
          onLine: (line) => {
            const match = LISTENING.exec(line);
            if (match?.[1]) announce?.(match[1]);
            const pid = WATCH_PID_LINE.exec(line);
            if (pid?.[1]) name?.(Number(pid[1]));
          },
        },
      ),
    );
    this.props.logger.info('model_server.launching', {
      model: entry.id,
      weights: cached.weightsPath,
      logFile,
      // R13: which build serves it.
      engine: engine === undefined ? 'stock' : { id: engine.engine.id, commit: engine.engine.commit },
    });

    // A chat entry's own bound to health, in place of the server's (docs/plans/archive/model-builds.md R25).
    const readyMs = (entry.kind === 'chat' ? entry.serve.readyTimeoutMs : undefined) ?? this.props.readyTimeoutMs;
    const ready = this.awaitReady(alias, child, Promise.all([announced, named]), logFile, apiKey, readyMs);
    this.launches += 1;
    const serving: Serving = {
      entry,
      process: child,
      ready,
      server: this.launches,
      endpoint: undefined,
      holds: 0,
      lastUsed: undefined,
      pid: undefined,
      holder,
    };
    this.serving.set(entry.id, serving);
    // Named for a stop that cannot end it (model_server.stop_failed): the pid the orphan sweep and a person look for;
    // and its holder's process, by pid and start time (R3, R37).
    void named.then(async (pid) => {
      serving.pid = pid;
      try {
        holder.setProcess(pid, await present(this.admission, 'the admission').startedAtOf(pid));
      } catch (error) {
        this.props.logger.error('resources.read_failed', { command: `ps -o lstart= -p ${String(pid)}`, error });
      }
    });
    // Its idle time counts from when it is ready, not from the launch: a slow start is not idleness. A failed start is
    // handled below, where `ready` is awaited.
    ready.then(
      (endpoint) => {
        serving.endpoint = endpoint;
        serving.lastUsed ??= this.props.now();
        // In use from its admission until it is ready; then while a lease holds it (R6, R8).
        holder.inUse(serving.holds > 0);
      },
      () => undefined,
    );
    // Once launched, an exit at any time means the model is no longer served.
    child.exited.then(
      (exit) => {
        // Its memory is given back only once its exit is seen (R37).
        holder.release();
        // Only this server's entry: one stopIdle stopped may already have a successor under the same id.
        if (this.serving.get(entry.id)?.process === child) this.serving.delete(entry.id);
        // Only an exit nobody asked for is a warning; stopAll, stopIdle and unloadIdle log their own.
        if (!this.asked.has(child)) {
          this.props.logger.warn('model_server.exited', { model: entry.id, code: exit.code, signal: exit.signal });
        }
      },
      (error: unknown) => {
        holder.release();
        if (this.serving.get(entry.id)?.process === child) this.serving.delete(entry.id);
        // A server whose log could not be written ran, and has exited: its error names the exit beside the write's failure.
        if (error instanceof LogWriteFailed)
          this.props.logger.error('model_server.log_failed', { model: entry.id, logFile: error.logFile, error });
        else this.props.logger.error('model_server.spawn_failed', { model: entry.id, error });
      },
    );
    try {
      return await ready;
    } catch (error) {
      if (this.serving.get(entry.id)?.process === child) this.serving.delete(entry.id);
      child.kill('SIGKILL');
      throw error;
    }
  }

  /**
   * The start's admission, after the last check and before the launch (resource-scheduler R6): its holder counts from
   * here for the whole of its start, so the memory of a server still loading is never granted to another. A chat or
   * embedding entry is admitted at its required peak, `serve.residentPeakGiB` (Answered 14; the definitions refuse an
   * entry that records none, so no start is admitted at 0 GiB). A refusal is thrown ModelServerRefused. `evict` false
   * asks the scheduler to stop no idle holder for it (cloud-connect-inference R40).
   */
  private async admitStart(entry: ServedEntry, evict: boolean): Promise<HolderHandle> {
    const admission = this.admission;
    if (admission === undefined)
      throw new ModelServerFailed(entry.id, 'no scheduler admits its start (resource-scheduler R6)');
    const admitted = await admission.admit({
      kind: 'model',
      name: entry.id,
      needGiB: entry.serve.residentPeakGiB,
      ...(evict ? {} : { evict: false as const }),
    });
    if (!admitted.ok) throw new ModelServerRefused(entry.id, admitted.detail);
    return admitted.holder;
  }

  /** The launch, its holder released when it throws: nothing was started, so nothing holds the memory (R6). */
  private launchHeld(holder: HolderHandle, launch: () => LaunchedProcess): LaunchedProcess {
    try {
      return launch();
    } catch (error) {
      holder.release();
      throw error;
    }
  }

  /**
   * A chat entry's engine, located (R11, R22): its file, the binary's absolute path, the entry's load flags and the
   * serving props; undefined for an entry without one. A failed locate fails the start as a server that did not start
   * does, the engine's reason in its detail.
   */
  private async engineOf(entry: ServedEntry): Promise<
    | {
        readonly engine: Engine;
        readonly binary: string;
        readonly args: readonly string[];
        readonly serving: EngineServing;
      }
    | undefined
  > {
    if (entry.kind !== 'chat' || entry.engine === undefined) return undefined;
    const serving = this.engines;
    if (serving === undefined)
      throw new ModelServerFailed(
        entry.id,
        `it names the engine ${entry.engine}, and this model server serves no engine`,
      );
    const engine = await serving.find(entry.engine);
    try {
      return { engine, binary: await serving.store.locate(engine), args: entry.serve.args ?? [], serving };
    } catch (error) {
      if (error instanceof EngineFailed) throw new ModelServerFailed(entry.id, error.message, { cause: error });
      throw error;
    }
  }

  /** No server starts once stopAll has begun: it would outlive the stop, and nothing would stop it. */
  private refuseIfStopped(entry: ServedEntry): void {
    if (this.stopped) throw new ModelServerFailed(entry.id, 'the model servers are being stopped');
  }

  async stopAll(): Promise<void> {
    this.stopped = true;
    const all = [...this.serving.entries()];
    // And each already being stopped — an idle unload under way, out of `serving` already — so none outlives stopAll.
    const already = [...this.stopping.values()];
    await Promise.all([
      ...all.map(([model, serving]) => this.stopProcess(model, serving, 'model_server.stopped')),
      ...already,
    ]);
    // The key dies with its servers; the next instance writes a new one. A key file still being written is waited for,
    // so that it is removed here, never written after: its failure is the ensureServing's that awaits it, which throws
    // it.
    await this.key?.catch(() => undefined);
    this.key = undefined;
    await rm(this.props.keyFile, { force: true });
  }

  async stopIdle(inUse: () => ReadonlySet<string>): Promise<string[]> {
    const stopped: string[] = [];
    await Promise.all(
      [...this.serving.entries()].map(async ([model, serving]) => {
        if (inUse().has(model)) return;
        // A server still starting is awaited first (R3); one whose start fails has removed itself, and said why.
        const started = await serving.ready.then(
          () => true,
          () => false,
        );
        // Read again in the same turn as the stop: a launch registers the model it needs before it asks for a server,
        // so no launch is handed this server once it is taken out of `serving` here; nor is a call holding it cut off.
        if (!started || inUse().has(model) || serving.holds > 0 || this.serving.get(model) !== serving) return;
        this.serving.delete(model);
        if (await this.stopProcess(model, serving, 'model_server.stopped_idle')) stopped.push(model);
      }),
    );
    return stopped.sort(byCodeUnit);
  }

  async lease(entry: ServedEntry, cached: CachedModel, options: LeaseOptions = {}): Promise<ModelLease> {
    let serving = this.serving.get(entry.id);
    if (serving === undefined) {
      // Not served — unloaded idle, or stopped — so this call waits for a start: logged with how long it waited, the
      // cost an idle unload put on the call (idle-shutdown R2). Only a start is admitted, as `options` says.
      const started = this.props.now();
      await this.ensureServing(entry, cached, options);
      serving = this.serving.get(entry.id);
      if (serving === undefined) throw new ModelServerFailed(entry.id, 'its server stopped as soon as it was ready');
      this.props.logger.info('model_server.reloaded', { model: entry.id, ms: this.props.now() - started });
    }
    // Found and held in the same turn: an unload or idle stop that runs after this sees the hold.
    const held = serving;
    this.hold(held);
    let endpoint: ModelEndpoint;
    try {
      endpoint = await held.ready;
    } catch (error) {
      this.unhold(held);
      throw error;
    }
    return this.leaseOf(held, endpoint);
  }

  holdServer(model: string, server: number): ModelLease | undefined {
    const serving = this.serving.get(model);
    if (serving?.server !== server || serving.endpoint === undefined) return undefined;
    this.hold(serving);
    return this.leaseOf(serving, serving.endpoint);
  }

  /** The lease of a hold already counted on `held`: its release, once, ends the hold and stamps the idle clock. */
  private leaseOf(held: Serving, endpoint: ModelEndpoint): ModelLease {
    let released = false;
    return {
      endpoint,
      server: held.server,
      release: () => {
        if (released) return;
        released = true;
        held.lastUsed = this.props.now();
        this.unhold(held);
      },
    };
  }

  /** One more hold: its holder in use (R8: never evicted while a lease holds it). */
  private hold(serving: Serving): void {
    serving.holds += 1;
    serving.holder.inUse(true);
  }

  /** One hold fewer: its holder idle once none is left and it is ready. */
  private unhold(serving: Serving): void {
    serving.holds -= 1;
    if (serving.holds === 0 && serving.endpoint !== undefined) serving.holder.inUse(false);
  }

  admitWith(admission: ModelAdmission): void {
    this.admission = admission;
  }

  async unloadNow(model: string): Promise<boolean> {
    const serving = this.serving.get(model);
    // Taken out of `serving` in the same turn as the check: a lease after this starts the model again (R8).
    if (serving === undefined || serving.holds > 0 || serving.endpoint === undefined) return false;
    this.serving.delete(model);
    return this.stopProcess(model, serving, 'model_server.unloaded_now');
  }

  async unloadIdle(idleMs: number): Promise<string[]> {
    const now = this.props.now();
    // Taken out of `serving` in one turn, before any await: a lease taken after this finds none and starts the model
    // again; one taken before it holds the server, which is then not idle.
    const idle: { readonly model: string; readonly serving: Serving; readonly idleFor: number }[] = [];
    for (const [model, serving] of this.serving) {
      if (serving.holds > 0 || serving.lastUsed === undefined) continue;
      const idleFor = now - serving.lastUsed;
      if (idleFor < idleMs) continue;
      this.serving.delete(model);
      idle.push({ model, serving, idleFor });
    }
    const ended = await Promise.all(
      idle.map(({ model, serving, idleFor }) =>
        this.stopProcess(model, serving, 'model_server.unloaded_idle', { idleMs: idleFor }),
      ),
    );
    return idle
      .filter((_, i) => ended[i] === true)
      .map(({ model }) => model)
      .sort(byCodeUnit);
  }

  /**
   * SIGTERM, then SIGKILL after STOP_GRACE_MS, then at most STOP_KILL_MS more; resolves true once it has exited,
   * logging `event` with `fields`, or false when its exit was not seen by then, logging `model_server.stop_failed`
   * (R2-DESIGN-013: the wait had no bound). Registered in `stopping` until it resolves, for stopAll.
   */
  private stopProcess(
    model: string,
    serving: Serving,
    event:
      'model_server.stopped' | 'model_server.stopped_idle' | 'model_server.unloaded_idle' | 'model_server.unloaded_now',
    fields: Readonly<Record<string, number>> = {},
  ): Promise<boolean> {
    const { process } = serving;
    this.asked.add(process);
    // Asked to stop: never evicted again, and counted until its exit is seen (R37).
    serving.holder.stopping();
    const stop = this.endProcess(model, serving, event, fields).finally(() => {
      this.stopping.delete(process);
    });
    this.stopping.set(process, stop);
    return stop;
  }

  /** stopProcess's signals and bounded waits, and its log line. */
  private async endProcess(
    model: string,
    serving: Serving,
    event:
      'model_server.stopped' | 'model_server.stopped_idle' | 'model_server.unloaded_idle' | 'model_server.unloaded_now',
    fields: Readonly<Record<string, number>>,
  ): Promise<boolean> {
    const { process } = serving;
    // A rejection is an exit too — never started, or its log could not be written: the exited handler in ensureServing
    // has logged it.
    const exited = process.exited.then(
      () => true,
      () => true,
    );
    process.kill('SIGTERM');
    let ended = await within(exited, STOP_GRACE_MS);
    if (!ended) {
      process.kill('SIGKILL');
      ended = await within(exited, STOP_KILL_MS);
    }
    if (ended) this.props.logger.info(event, { model, ...fields });
    else {
      const pid = serving.pid ?? null;
      const watchPid = process.pid ?? null;
      this.props.logger.error('model_server.stop_failed', {
        model,
        pid,
        watchPid,
        error: new Error(
          `llama-server (pid ${String(pid)}, its watch's ${String(watchPid)}) not seen to exit ${String(STOP_KILL_MS)} ms after SIGKILL`,
        ),
      });
    }
    return ended;
  }

  /**
   * Resolves once the server has announced its address and its pid has been named (`announced`) and /health answers;
   * rejects with ModelServerFailed if it exits first, or its `exited` rejects first (its error the cause), or
   * `readyMs` passes: the entry's own readyTimeoutMs, or the server's (model-builds R25).
   */
  private async awaitReady(
    model: string,
    child: LaunchedProcess,
    announced: Promise<readonly [string, number]>,
    logFile: string,
    apiKey: string,
    readyMs: number,
  ): Promise<ModelEndpoint> {
    // One deadline owns the wait (the s4 review R1-RELIABILITY-001): the timer at readyTimeoutMs. The health poll
    // runs beside it until that fires or the server is healthy — its last completed check is part of the timeout's
    // message, beside the log tail; a start that never announced has no check to name.
    let lastCheck: string | undefined;
    // A rejected exit — the launch not started (CommandNotFound, `<file> failed to start: …`), or its log not written
    // (LogWriteFailed) — fails the start as an exit does, its error the cause (R2-DOCS-018: it was thrown as it was,
    // which classify answers `internal`, and onLeased throws instead of answering `unavailable`).
    const died = child.exited.then(
      async (exit) => {
        throw new ModelServerFailed(
          model,
          `llama-server exited (code ${String(exit.code)}, signal ${String(exit.signal)}) before becoming healthy:\n${await logTail(logFile)}`,
        );
      },
      (error: unknown) => {
        throw new ModelServerFailed(model, `its launch failed before it became healthy: ${(error as Error).message}`, {
          cause: error,
        });
      },
    );
    let deadlineTimer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      deadlineTimer = setTimeout(() => {
        void (async () => {
          const last = lastCheck === undefined ? '' : `; last check: ${lastCheck}`;
          reject(
            new ModelServerFailed(model, `not healthy within ${String(readyMs)} ms${last}:\n${await logTail(logFile)}`),
          );
        })();
      }, readyMs);
    });
    const stopPolling = new AbortController();
    try {
      const [baseUrl, pid] = await Promise.race([announced, died, timedOut]);
      await Promise.race([
        this.pollHealth(baseUrl, (check) => (lastCheck = check), stopPolling.signal),
        died,
        timedOut,
      ]);
      // pid is llama-server's own, as the orphan sweep finds it; watchPid the watch the daemon started it under.
      this.props.logger.info('model_server.ready', { model, baseUrl, pid, watchPid: child.pid ?? null });
      return { baseUrl, model, apiKey };
    } finally {
      clearTimeout(deadlineTimer);
      // The poll is only a race participant too: whatever ended the wait ends it here.
      stopPolling.abort();
      // `died` is only a race participant; once ready, a later exit is handled
      // by the exited handler, so its rejection here is expected and inert.
      died.catch(() => undefined);
    }
  }

  /** Polls /health until it answers ok or `stop` aborts the wait; every completed check is handed to `last`. */
  private async pollHealth(baseUrl: string, last: (check: string) => void, stop: AbortSignal): Promise<void> {
    while (!stop.aborted) {
      try {
        const response = await this.props.fetch(`${baseUrl}/health`, {
          signal: boundedSignal(HEALTH_REQUEST_TIMEOUT_MS),
        });
        if (response.ok) return;
        // 503 while the model loads is expected; remember it and keep polling.
        last(`GET /health answered HTTP ${String(response.status)}`);
      } catch (error) {
        // Refused while the server binds is expected; remember it and keep polling.
        last(`GET /health failed: ${(error as Error).message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
    }
  }
}

/** Whether `ended` settles within `ms`: its own value, or false at the bound; the timer cleared either way. */
async function within(ended: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      ended,
      new Promise<false>((resolve) => {
        timer = setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function logTail(logFile: string): Promise<string> {
  try {
    return tail(await readFile(logFile, 'utf8'));
  } catch (error) {
    return `(could not read ${logFile}: ${(error as Error).message})`;
  }
}

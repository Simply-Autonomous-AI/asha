// The run-model routes' service (docs/plans/archive/model-training-team.md R33): `POST /agent/v1/run-models` serves one file of
// a channel's own succeeded job as a run model, once the caller is its pack's runModels member and the five checks
// (index.ts) pass, and holds it in use by a lease from its answer until `DELETE /agent/v1/run-models`, so the scheduler
// never evicts it. A run model belongs to its channel, not to a token; the channel holds at most two. The daemon
// removes a channel's run models when its team stops or its state is reset, and every one at its own stop.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { DefinitionError, type ChatModelEntry } from '../definitions/index.js';
import { JobFolderRefused } from '../jobs/folder.js';
import type { JobRecord } from '../jobs/record.js';
import type { Logger } from '../log.js';
import {
  ModelServerFailed,
  ModelServerRefused,
  RunFileInvalid,
  type ModelLease,
  type ModelServer,
  type RunFileRequest,
} from '../model-server/index.js';
import { treeDigest } from '../model-store/index.js';
import { GgufHeaderInvalid, readGgufHeader, type GgufFile } from './gguf-header.js';
import {
  checkRunModelRequest,
  parseRunModelRequest,
  RunModelSlots,
  type RunModelChecks,
  type RunModelRefusal,
} from './index.js';

/** Who calls a run-model route: its channel, its pack, its member name, and its pack's runModels when it has one. */
export interface RunModelCaller {
  readonly channel: string;
  readonly module: string;
  /** Its team member name; null for an agent of no team. */
  readonly member: string | null;
  /** Its pack manifest's `runModels`; undefined when its pack declares none, or it is of no pack. */
  readonly grant:
    { readonly member: string; readonly commands: readonly string[]; readonly bases: readonly string[] } | undefined;
}

/** A route's answer: served, ok, or an expected refusal as data (PRINCIPLES §11). */
export type RunModelAnswer =
  | { readonly ok: true; readonly model: string; readonly server: number }
  | { readonly ok: true }
  | RunModelRefusal
  | { readonly ok: false; readonly reason: 'insufficient_resources' | 'unavailable'; readonly detail: string };

export interface RunModelServiceProps {
  /** What the five checks read (index.ts), for every channel and pack. */
  readonly checks: Pick<RunModelChecks, 'job' | 'base' | 'outputFile' | 'header' | 'size'>;
  /** `ASHA_HOME/jobs/<channel>/<id>/out`, a job's sealed output. */
  readonly sealed: (channel: string, id: string) => string;
  /** The base's catalogue entry, whose engine, window and bounds serve the file. */
  readonly baseEntry: (id: string) => Promise<ChatModelEntry>;
  /** The model server's start of the file and its lease (LlamaCppServer.leaseRunFile). */
  readonly lease: (run: RunFileRequest) => Promise<ModelLease>;
  /** Stops a model's server now, true once its exit is seen within its bound (resource-scheduler R37's unloadNow). */
  readonly unload: (name: string) => Promise<boolean>;
  /** Whether `server` is still the model's running server: false once its process has ended (ModelServer.holdServer). */
  readonly live: (name: string, server: number) => boolean;
  readonly logger: Logger;
}

const CALLER_REFUSAL: RunModelRefusal = {
  ok: false,
  reason: 'invalid_arguments',
  field: 'caller',
  detail: "only the member its pack's runModels names may serve a run's file",
};

/** A held run model: the lease that holds it in use, and its base entry — its call's template arguments, tools' form and bounds (R37). */
interface HeldRunModel {
  readonly lease: ModelLease;
  readonly base: ChatModelEntry;
}

/** A run model as its member's measurement call finds it: its server, or the end of a server whose process ended. */
export type ServedRunModel =
  | {
      readonly ok: true;
      readonly endpoint: ModelLease['endpoint'];
      readonly server: number;
      readonly base: ChatModelEntry;
    }
  | { readonly ok: false; readonly reason: 'unavailable'; readonly detail: string };

export class RunModelService {
  /** Each channel's run models, by name. */
  private readonly channels = new Map<string, Map<string, HeldRunModel>>();
  /**
   * Each channel's removals so far, and every channel's (removeAll, releaseAll): a POST that began before one keeps
   * nothing (R33: a channel's run models are removed when its team stops or its state is reset).
   */
  private readonly removals = new Map<string, number>();
  private allRemovals = 0;
  private readonly slots = new RunModelSlots();

  constructor(private readonly props: RunModelServiceProps) {}

  /** The names of the run models `channel` holds, in the order they were served. */
  held(channel: string): string[] {
    return [...(this.channels.get(channel)?.keys() ?? [])];
  }

  /**
   * The run model `model` of the caller's channel, for its measurement call (R33 "The call", R37): its server's
   * endpoint and number and its base entry; undefined for any caller but its pack's runModels member, and for a name
   * that is no run model its channel holds. A run model whose server's process has ended is released and forgotten,
   * and answered `unavailable` (R33: "if its process ends, its calls answer `unavailable` and the holder is released").
   */
  served(caller: RunModelCaller, model: string): ServedRunModel | undefined {
    if (granted(caller) === undefined) return undefined;
    const held = this.channels.get(caller.channel);
    const kept = held?.get(model);
    if (held === undefined || kept === undefined) return undefined;
    if (!this.alive(caller.channel, held, model, kept))
      return {
        ok: false,
        reason: 'unavailable',
        detail: `${model}'s server ${String(kept.lease.server)} has ended: it is released, and is no run model now`,
      };
    return { ok: true, endpoint: kept.lease.endpoint, server: kept.lease.server, base: kept.base };
  }

  /** `POST /agent/v1/run-models` (R33): the run model's name and server once leased, or the refusal. */
  async post(caller: RunModelCaller, body: unknown): Promise<RunModelAnswer> {
    const grant = granted(caller);
    if (grant === undefined) return CALLER_REFUSAL;
    const request = parseRunModelRequest(body);
    if ('ok' in request) return request;
    const name = `job ${request.job}/${request.path}`;
    const removals = this.removalsOf(caller.channel);
    const held = this.channels.get(caller.channel);
    const existing = held?.get(name);
    // A run model whose server has ended is forgotten here, and served afresh by this request.
    if (held !== undefined && existing !== undefined && this.alive(caller.channel, held, name, existing))
      return { ok: true, model: name, server: existing.lease.server };
    const checked = await checkRunModelRequest(request, {
      ...this.props.checks,
      channel: caller.channel,
      module: caller.module,
      grant,
      held: (channel) => this.held(channel),
      slots: this.slots,
    });
    if (!checked.ok) return checked;
    try {
      // The record the checks passed, read again: a discard since is the model server's own refusal (R39), and a
      // record a reset of the channel's state removed since is refused as the checks refuse a job not there.
      const job = await this.props.checks.job(caller.channel, request.job);
      if (job === undefined)
        return {
          ok: false,
          reason: 'invalid_arguments',
          field: 'job',
          detail: `no job ${request.job} in this channel`,
        };
      const base = await this.props.baseEntry(request.base);
      const lease = await this.props.lease({
        job,
        sealed: this.props.sealed(caller.channel, request.job),
        path: request.path,
        sha256: request.sha256,
        size: request.size,
        base,
        declaredGiB: checked.plan.peakGiB,
      });
      return await this.keep(caller.channel, name, { lease, base }, removals);
    } catch (error) {
      return this.startFailed(caller.channel, name, error);
    } finally {
      checked.slot.release();
    }
  }

  /** `DELETE /agent/v1/run-models` `{model}` (R33): answered only once its server's stop is seen, or unavailable. */
  async delete(caller: RunModelCaller, body: unknown): Promise<RunModelAnswer> {
    if (granted(caller) === undefined) return CALLER_REFUSAL;
    const model = isModelBody(body) ? body.model : undefined;
    if (model === undefined)
      return { ok: false, reason: 'invalid_arguments', field: 'model', detail: 'must be a run model name' };
    const held = this.channels.get(caller.channel);
    const kept = held?.get(model);
    if (held === undefined || kept === undefined)
      return {
        ok: false,
        reason: 'invalid_arguments',
        field: 'model',
        detail: `${model} is no run model of this channel`,
      };
    if (await this.stop(caller.channel, held, model, kept)) return { ok: true };
    return {
      ok: false,
      reason: 'unavailable',
      detail: `${model}'s server was not seen to stop within its bound: it is left stopping`,
    };
  }

  /** Every run model of `channel` released and stopped (its team's stop, its state's reset); a failed stop is logged. */
  async removeChannel(channel: string): Promise<void> {
    this.removals.set(channel, (this.removals.get(channel) ?? 0) + 1);
    const held = this.channels.get(channel);
    if (held === undefined) return;
    for (const [model, kept] of [...held]) {
      if (!(await this.stop(channel, held, model, kept)))
        this.props.logger.error('run_model.stop_failed', {
          channel,
          model,
          error: new Error(`${model}'s server was not seen to stop within its bound`),
        });
    }
  }

  /** Every channel's run models removed, as removeChannel removes one's (a reset of all saved state). */
  async removeAll(): Promise<void> {
    this.allRemovals += 1;
    for (const channel of [...this.channels.keys()]) await this.removeChannel(channel);
  }

  /**
   * Every lease released and every run model forgotten, none stopped here: at the daemon's stop, whose model server's
   * own stopAll stops every server it started, run models' among them, so that a run model does not outlive it.
   */
  releaseAll(): void {
    this.allRemovals += 1;
    const held = [...this.channels.values()];
    this.channels.clear();
    held
      .flatMap((models) => [...models.values()])
      .forEach(({ lease }) => {
        lease.release();
      });
  }

  /** The removals of `channel` and of every channel so far, as one figure a later removal changes. */
  private removalsOf(channel: string): string {
    return `${String(this.allRemovals)}/${String(this.removals.get(channel) ?? 0)}`;
  }

  /** Whether a held run model's server still runs; one that has ended is released and forgotten, and logged. */
  private alive(channel: string, held: Map<string, HeldRunModel>, model: string, kept: HeldRunModel): boolean {
    if (this.props.live(model, kept.lease.server)) return true;
    this.forget(channel, held, model, kept);
    this.props.logger.warn('run_model.ended', { channel, model, server: kept.lease.server });
    return false;
  }

  /**
   * The lease kept; for a file another request leased meanwhile, released and that one answered; and for a channel
   * whose run models were removed since the POST began (its team's stop, its state's reset, the daemon's stop),
   * released and stopped, and answered `unavailable`, so that no run model outlives its removal.
   */
  private async keep(channel: string, name: string, kept: HeldRunModel, removals: string): Promise<RunModelAnswer> {
    const { lease } = kept;
    if (this.removalsOf(channel) !== removals) {
      lease.release();
      const stopped = await this.props.unload(name);
      this.props.logger.warn('run_model.removed_while_starting', {
        channel,
        model: name,
        server: lease.server,
        stopped,
      });
      return {
        ok: false,
        reason: 'unavailable',
        detail: `the channel's run models were removed while ${name} started: it is stopped${stopped ? '' : ' (its stop not yet seen)'}`,
      };
    }
    let held = this.channels.get(channel);
    if (held === undefined) {
      held = new Map();
      this.channels.set(channel, held);
    }
    const raced = held.get(name);
    if (raced !== undefined) {
      lease.release();
      return { ok: true, model: name, server: raced.lease.server };
    }
    held.set(name, kept);
    this.props.logger.info('run_model.served', { channel, model: name, server: lease.server });
    return { ok: true, model: name, server: lease.server };
  }

  /** A start that failed, answered as a model call's is (a memory refusal's detail whole); any other error thrown. */
  private startFailed(channel: string, name: string, error: unknown): RunModelAnswer {
    if (error instanceof RunFileInvalid)
      return { ok: false, reason: 'invalid_arguments', field: error.field, detail: error.detail };
    if (!(error instanceof ModelServerFailed)) throw error;
    this.props.logger.error('run_model.start_failed', { channel, model: name, error });
    if (error instanceof ModelServerRefused)
      return { ok: false, reason: 'insufficient_resources', detail: error.detail };
    return { ok: false, reason: 'unavailable', detail: error.message };
  }

  /** Releases the lease, forgets the run model, and stops its server: true once its exit is seen. */
  private async stop(
    channel: string,
    held: Map<string, HeldRunModel>,
    model: string,
    kept: HeldRunModel,
  ): Promise<boolean> {
    this.forget(channel, held, model, kept);
    return this.props.unload(model);
  }

  /** The run model forgotten and its lease released. */
  private forget(channel: string, held: Map<string, HeldRunModel>, model: string, kept: HeldRunModel): void {
    held.delete(model);
    if (held.size === 0) this.channels.delete(channel);
    kept.lease.release();
  }
}

/** The caller's grant when it is the member its pack's runModels names; undefined for any other caller. */
function granted(caller: RunModelCaller): RunModelChecks['grant'] | undefined {
  return caller.grant !== undefined && caller.member === caller.grant.member ? caller.grant : undefined;
}

function isModelBody(body: unknown): body is { readonly model: string } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  const model = (body as Record<string, unknown>)['model'];
  return keys.length === 1 && typeof model === 'string' && model !== '';
}

/** R33 (4): a header's metadata is read within this bound. */
const HEADER_TIMEOUT_MS = 5_000;

/** What the composition root gives the service's wiring (compose.ts). */
export interface RunModelWiring {
  /** `ASHA_HOME/jobs/<channel>/<id>/`, a job's record folder (JobStore.recordDir), whose `out/` is its sealed output. */
  readonly recordDir: (channel: string, id: string) => string;
  /** The model cache, where the store promotes each entry's files to `sha256-<tree digest>/`. */
  readonly modelsDir: string;
  readonly jobs: { find(channel: string, id: string): Promise<JobRecord | undefined> };
  readonly definitions: { chatModel(id: string): Promise<ChatModelEntry> };
  /** Opens `path` in the sealed folder `sealed` through no link (the job folder's openSealedFile): a test's seam. */
  readonly openSealed: (sealed: string, path: string) => Promise<GgufFile>;
  readonly modelServer: Pick<ModelServer, 'leaseRunFile' | 'unloadNow' | 'holdServer'>;
  readonly logger: Logger;
}

/**
 * The service's props as the daemon builds them: a job by the runner's own find; a base as its catalogue entry's
 * recorded peak and its weights file in the model cache, read where the store keeps it and never downloaded (a file
 * not there is marked missing, which the checks refuse naming the base: model-training-team Answered 37); a sealed file's header read through no link by the job folder's rules
 * (jobs/folder.ts) and a base's by its path, each within 5,000 ms; the lease and the stop by the model server.
 */
export function runModelServiceProps(w: RunModelWiring): RunModelServiceProps {
  const sealed = (channel: string, id: string): string => join(w.recordDir(channel, id), 'out');
  /** Each sealed file outputFile named, by its path: read by the job folder's rules when its header is read. */
  const sealedFiles = new Map<string, { readonly sealed: string; readonly path: string }>();
  const openSealed = async (file: string, inJob: { readonly sealed: string; readonly path: string }) => {
    try {
      return await w.openSealed(inJob.sealed, inJob.path);
    } catch (error) {
      if (error instanceof JobFolderRefused) throw new GgufHeaderInvalid(file, error.message);
      throw error;
    }
  };
  return {
    checks: {
      job: (channel, id) => w.jobs.find(channel, id),
      base: async (id) => {
        let entry: ChatModelEntry;
        try {
          entry = await w.definitions.chatModel(id);
        } catch (error) {
          if (error instanceof DefinitionError) return undefined;
          throw error;
        }
        const peakGiB = entry.serve.residentPeakGiB;
        const weightsFile = join(w.modelsDir, `sha256-${treeDigest(entry.files)}`, entry.weights);
        // Answered 37: the team's launch downloads the pack's bases; a file not there since is refused, never fetched.
        return (await cached(weightsFile)) ? { peakGiB, weightsFile } : { peakGiB, weightsFile, missing: true };
      },
      outputFile: (job, path) => {
        const dir = sealed(job.channel, job.id);
        const file = join(dir, path);
        sealedFiles.set(file, { sealed: dir, path });
        return file;
      },
      header: (file) => {
        // The check reads a file's header straight after outputFile names it (checkRunModelRequest).
        const inJob = sealedFiles.get(file);
        sealedFiles.delete(file);
        return readGgufHeader(file, {
          timeoutMs: HEADER_TIMEOUT_MS,
          strayFailure: (error) => {
            w.logger.error('run_model.header_stray_failure', { file, error });
          },
          ...(inJob === undefined ? {} : { open: () => openSealed(file, inJob) }),
        });
      },
      size: async (file) => (await stat(file)).size,
    },
    sealed,
    baseEntry: (id) => w.definitions.chatModel(id),
    lease: (run) => w.modelServer.leaseRunFile(run),
    unload: (name) => w.modelServer.unloadNow(name),
    // A hold taken and at once released: whether that server is still the model's and ready, starting nothing.
    live: (name, server) => {
      const lease = w.modelServer.holdServer(name, server);
      lease?.release();
      return lease !== undefined;
    },
    logger: w.logger,
  };
}

/** Whether the model cache holds `file`: absent is false; any other failure to stat it is thrown. */
async function cached(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

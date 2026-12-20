// Run models (docs/plans/archive/model-training-team.md R33): the checks the daemon makes on `POST /agent/v1/run-models` before
// it starts anything. A request names a `.gguf` one of the channel's own succeeded jobs wrote, the catalogue base it is
// to be served as, and the chat template it must embed; it is accepted only when (1) the job is a succeeded, undiscarded
// job of the caller's channel and pack, of a command the manifest's `runModels` lists, (2) the path is one `.gguf` of its
// sealed outputs with that sha256 and size, (3) the base is one the manifest lists and the peak its entry's, (4) the
// file's header is its base's and its size within 1 % of the base's, and (5) its template is the profile's. Each
// failure is `invalid_arguments` naming the field, and nothing is started. The channel's bound of two is reserved before
// the first check reads anything, so that two requests checked at once cannot both pass it. The routes, the serving and
// the measurement call are this plan's later pieces.

import { join, relative } from 'node:path';

import { DefinitionError, UnknownImage } from '../definitions/index.js';
import { JOB_ID_PATTERN, type JobRecord } from '../jobs/record.js';
import { GgufHeaderInvalid, type GgufHeader } from './gguf-header.js';

/** A run's file may be larger than its base's weights by at most this fraction (R33 (4)). */
const SIZE_TOLERANCE = 0.01;
/** A channel holds at most this many run models at once: the base's and one iteration's (R33). */
const RUN_MODELS_PER_CHANNEL = 2;
/** A sha256 in lower-case hex: matches 64 times "a", not the same in upper case. */
const SHA256 = /^[0-9a-f]{64}$/;
/** A run model's alias carries this many characters of its file's sha256 (R33). */
const ALIAS_SHA_CHARS = 16;
const REQUEST_KEYS = ['job', 'path', 'sha256', 'size', 'base', 'peakGiB', 'chatTemplateSha256'] as const;

/** `POST /agent/v1/run-models`'s body (R33). */
export interface RunModelRequest {
  readonly job: string;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly base: string;
  readonly peakGiB: number;
  readonly chatTemplateSha256: string;
}

/** A request refused before anything starts: `invalid_arguments`, naming the field. */
export interface RunModelRefusal {
  readonly ok: false;
  readonly reason: 'invalid_arguments';
  readonly field: string;
  readonly detail: string;
}

/** What an accepted request is served as (R33 "What is served"). */
export interface RunModelPlan {
  /** `job <id>/<path>`, its name as resource-scheduler R39 gives one. */
  readonly name: string;
  /** `run-<job id>-<the sha256's first 16 characters>`: its server's alias and log name. */
  readonly alias: string;
  /** The file inside the job's sealed output, served from there. */
  readonly file: string;
  readonly base: string;
  /** The base entry's `serve.residentPeakGiB`, the figure it is held at. */
  readonly peakGiB: number;
}

/** A base as the checks need it: its entry's recorded peak, and its weights file in the model cache. */
interface RunModelBase {
  readonly peakGiB: number;
  readonly weightsFile: string;
  /** The weights file is not in the model cache: a launch of the team downloads it (model-training-team Answered 37). */
  readonly missing?: true;
}

/** What the checks read, injected (PRINCIPLES §10). */
export interface RunModelChecks {
  /** The caller's channel and pack. */
  readonly channel: string;
  readonly module: string;
  /** The pack manifest's `runModels` commands and bases. */
  readonly grant: { readonly commands: readonly string[]; readonly bases: readonly string[] };
  /** The job's record in the caller's channel, or undefined when it has none of that id. */
  readonly job: (channel: string, id: string) => Promise<JobRecord | undefined>;
  /** A `chat` catalogue entry with its recorded peak and its cached weights, or undefined when it is none. */
  readonly base: (id: string) => Promise<RunModelBase | undefined>;
  /** The absolute path of `path` inside the job's sealed output. */
  readonly outputFile: (job: JobRecord, path: string) => string;
  readonly header: (file: string) => Promise<GgufHeader>;
  readonly size: (file: string) => Promise<number>;
  /** The names of the run models the channel holds now. */
  readonly held: (channel: string) => readonly string[];
  /** The daemon's one record of the requests being checked or started, each holding a slot of its channel. */
  readonly slots: RunModelSlots;
}

/** A slot of a channel's bound, held from a request's check until its run model is held or its start fails. */
export interface RunModelSlot {
  release(): void;
}

/**
 * The slots of each channel's bound of two that requests being checked or started hold (R33: "a third is refused").
 * A slot is taken synchronously, before a check awaits anything, so that two requests checked at once see each other;
 * two for one file share what they count, since they answer the same run model.
 */
export class RunModelSlots {
  private readonly pending = new Map<string, string[]>();

  /** A slot for `name` in `channel`, or the refusal when the channel's held and pending run models are two others. */
  reserve(channel: string, name: string, held: readonly string[]): RunModelSlot | RunModelRefusal {
    const pending = this.pending.get(channel) ?? [];
    const counted = new Set([...held, ...pending]);
    if (!counted.has(name) && counted.size >= RUN_MODELS_PER_CHANNEL)
      return refuse(
        'job',
        `this channel holds ${String(counted.size)} run models already, the most it may (the base's and one iteration's)`,
      );
    this.pending.set(channel, [...pending, name]);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const left = [...(this.pending.get(channel) ?? [])];
        left.splice(left.indexOf(name), 1);
        if (left.length === 0) this.pending.delete(channel);
        else this.pending.set(channel, left);
      },
    };
  }
}

function refuse(field: string, detail: string): RunModelRefusal {
  return { ok: false, reason: 'invalid_arguments', field, detail };
}

/** The body's shape: a closed object of the seven fields, each of its type; a refusal names the first that is not. */
export function parseRunModelRequest(raw: unknown): RunModelRequest | RunModelRefusal {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return refuse('body', `must be an object {${REQUEST_KEYS.join(', ')}}`);
  const o = raw as Record<string, unknown>;
  const unknown = Object.keys(o).find((k) => !(REQUEST_KEYS as readonly string[]).includes(k));
  if (unknown !== undefined) return refuse(unknown, 'is not a field of this request');
  const { job, path, sha256, size, base, peakGiB, chatTemplateSha256 } = o;
  if (typeof job !== 'string' || !JOB_ID_PATTERN.test(job)) return refuse('job', 'must be a job id');
  if (typeof path !== 'string' || path === '') return refuse('path', 'must be a non-empty string');
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return refuse('sha256', 'must be 64 lower-case hex');
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1)
    return refuse('size', 'must be a whole number of bytes from 1');
  if (typeof base !== 'string' || base === '') return refuse('base', 'must be a non-empty string');
  if (typeof peakGiB !== 'number' || !Number.isFinite(peakGiB)) return refuse('peakGiB', 'must be a number');
  if (typeof chatTemplateSha256 !== 'string' || !SHA256.test(chatTemplateSha256))
    return refuse('chatTemplateSha256', 'must be 64 lower-case hex');
  return { job, path, sha256, size, base, peakGiB, chatTemplateSha256 };
}

/** Check (1): a succeeded, undiscarded job of the caller's channel and pack, of a command the grant lists. */
async function checkJob(r: RunModelRequest, c: RunModelChecks): Promise<JobRecord | RunModelRefusal> {
  const job = await c.job(c.channel, r.job);
  if (job === undefined) return refuse('job', `no job ${r.job} in this channel`);
  if (job.module !== c.module) return refuse('job', `job ${r.job} is of module ${job.module}, not ${c.module}`);
  if (!c.grant.commands.includes(job.command))
    return refuse('job', `job ${r.job} is of command ${job.command}, which runModels does not list`);
  if (job.state !== 'succeeded' || job.discarded)
    return refuse('job', `job ${r.job} is ${job.discarded ? 'discarded' : job.state}, not succeeded and kept`);
  return job;
}

/** Check (2): one `.gguf` of the job's sealed outputs, with the sha256 and size they record. */
function checkOutput(r: RunModelRequest, job: JobRecord): RunModelRefusal | undefined {
  if (!r.path.endsWith('.gguf')) return refuse('path', `"${r.path}" does not end .gguf`);
  const output = (job.outputs ?? []).find((o) => o.path === r.path);
  if (output === undefined) return refuse('path', `"${r.path}" is not one of job ${job.id}'s outputs`);
  if (output.sha256 !== r.sha256)
    return refuse('sha256', `is not ${r.path}'s, which job ${job.id}'s outputs record as ${output.sha256}`);
  if (output.size !== r.size)
    return refuse(
      'size',
      `${String(r.size)} is not ${r.path}'s, which job ${job.id}'s outputs record as ${String(output.size)}`,
    );
  return undefined;
}

/** Check (4): the header's five fields equal the base's, and the file no more than 1 % larger. */
function checkHeader(
  file: { header: GgufHeader; size: number },
  base: { header: GgufHeader; size: number },
): RunModelRefusal | undefined {
  const a = file.header;
  const b = base.header;
  const fields: [string, unknown, unknown][] = [
    ['general.architecture', a.architecture, b.architecture],
    [`${b.architecture}.block_count`, a.blockCount, b.blockCount],
    [`${b.architecture}.embedding_length`, a.embeddingLength, b.embeddingLength],
    ['general.file_type', a.fileType, b.fileType],
    ['the count of tokenizer.ggml.tokens', a.tokenCount, b.tokenCount],
  ];
  const differs = fields.find(([, mine, theirs]) => mine !== theirs);
  if (differs !== undefined)
    return refuse(
      'path',
      `its ${differs[0]} ${JSON.stringify(differs[1])} is not its base's ${JSON.stringify(differs[2])}`,
    );
  if (file.size > base.size * (1 + SIZE_TOLERANCE))
    return refuse(
      'size',
      `${String(file.size)} bytes is more than 1 % over its base's weights file, ${String(base.size)} bytes`,
    );
  return undefined;
}

/** Check (5): the sha256 of the header's chat template, over the bytes the file holds, is the request's. */
function checkTemplate(r: RunModelRequest, header: GgufHeader): RunModelRefusal | undefined {
  if (header.chatTemplateSha256 === undefined)
    return refuse(
      'chatTemplateSha256',
      `the file has no tokenizer.chat_template; the request names ${r.chatTemplateSha256}`,
    );
  const sha = header.chatTemplateSha256;
  if (sha !== r.chatTemplateSha256)
    return refuse(
      'chatTemplateSha256',
      `the file's tokenizer.chat_template is ${sha}; the request names ${r.chatTemplateSha256}`,
    );
  return undefined;
}

async function readHeader(c: RunModelChecks, file: string): Promise<GgufHeader | RunModelRefusal> {
  try {
    return await c.header(file);
  } catch (error) {
    if (error instanceof GgufHeaderInvalid) return refuse('path', error.reason);
    throw error;
  }
}

/**
 * R33's five checks, in order, then the channel's bound of two: the plan the request is served by, or the first
 * refusal. The bound's slot is taken before the first check awaits anything and released on every refusal and every
 * failure; an accepted plan carries it, and its caller releases it once the run model is held, or its start has failed.
 * A request for a file the channel already holds, or is already starting, passes the bound, since it answers that one.
 */
export async function checkRunModelRequest(
  r: RunModelRequest,
  c: RunModelChecks,
): Promise<{ readonly ok: true; readonly plan: RunModelPlan; readonly slot: RunModelSlot } | RunModelRefusal> {
  const name = `job ${r.job}/${r.path}`;
  const slot = c.slots.reserve(c.channel, name, c.held(c.channel));
  let accepted = false;
  try {
    const checked = await fiveChecks(r, c);
    if ('ok' in checked) return checked;
    if ('ok' in slot) return slot;
    accepted = true;
    return {
      ok: true,
      plan: {
        name,
        alias: `run-${r.job}-${r.sha256.slice(0, ALIAS_SHA_CHARS)}`,
        file: checked.file,
        base: r.base,
        peakGiB: checked.peakGiB,
      },
      slot,
    };
  } finally {
    if (!accepted && !('ok' in slot)) slot.release();
  }
}

/** Checks (1) to (5): the file to serve and its base's peak, or the first refusal. */
async function fiveChecks(
  r: RunModelRequest,
  c: RunModelChecks,
): Promise<{ readonly file: string; readonly peakGiB: number } | RunModelRefusal> {
  const job = await checkJob(r, c);
  if ('ok' in job) return job;
  const output = checkOutput(r, job);
  if (output !== undefined) return output;
  if (!c.grant.bases.includes(r.base)) return refuse('base', `"${r.base}" is not one of runModels' bases`);
  const base = await c.base(r.base);
  if (base === undefined) return refuse('base', `"${r.base}" is no chat entry with a recorded peak`);
  if (r.peakGiB !== base.peakGiB)
    return refuse('peakGiB', `${String(r.peakGiB)} is not ${r.base}'s serve.residentPeakGiB, ${String(base.peakGiB)}`);
  if (base.missing === true)
    return refuse('base', `${r.base}'s weights file is not in the model cache: a launch of the team downloads it`);
  const file = c.outputFile(job, r.path);
  const header = await readHeader(c, file);
  if ('ok' in header) return header;
  const baseHeader = await c.header(base.weightsFile);
  const mismatch = checkHeader({ header, size: r.size }, { header: baseHeader, size: await c.size(base.weightsFile) });
  if (mismatch !== undefined) return mismatch;
  const template = checkTemplate(r, header);
  if (template !== undefined) return template;
  return { file, peakGiB: base.peakGiB };
}

/** A pack's `runModels` that its load refuses (R33): names the field, as the manifest's own parse does. */
export class RunModelsRefused extends Error {
  constructor(
    readonly field: string,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(`${field}: ${detail}`, options);
    this.name = 'RunModelsRefused';
  }
}

/** A `runModels` the load accepted, each base with the peak its entry records: what the install summary prints. */
export interface LoadedRunModels {
  readonly member: string;
  readonly commands: readonly string[];
  readonly bases: readonly { readonly id: string; readonly peakGiB: number }[];
}

/**
 * The load's half of R33's "Who may ask": the member is one of the pack's own team, whose recipe's image is one of
 * the pack's own, `images/<name>/` in the pack's folder, or one whose image.json says `"runModels": true` (the tree's
 * director, Answered 60), and says `"scripted": true` (never a model member, nor another tree's or pack's image); each base is a `chat` entry, the pack's or the tree's, with a recorded
 * `serve.residentPeakGiB`. Throws RunModelsRefused naming the field. That each command is a job command of a
 * hash-pinned environment is the manifest's parse.
 */
export async function loadRunModels(
  grant: { readonly member: string; readonly commands: readonly string[]; readonly bases: readonly string[] },
  pack: {
    readonly dir: string;
    readonly team: {
      readonly members: readonly { readonly name: string; readonly recipe: { readonly image: string } }[];
    };
  },
  definitions: {
    image(
      name: string,
    ): Promise<{ readonly dir: string; readonly manifest: { readonly scripted?: true; readonly runModels?: true } }>;
    chatModel(id: string): Promise<{ readonly serve: { readonly residentPeakGiB: number } }>;
  },
): Promise<LoadedRunModels> {
  const member = pack.team.members.find((m) => m.name === grant.member);
  if (member === undefined)
    throw new RunModelsRefused('runModels.member', `"${grant.member}" is not a member of the pack's own team`);
  const name = member.recipe.image;
  let image: { readonly dir: string; readonly manifest: { readonly scripted?: true; readonly runModels?: true } };
  try {
    image = await definitions.image(name);
  } catch (error) {
    if (!(error instanceof UnknownImage) && !(error instanceof DefinitionError)) throw error;
    throw new RunModelsRefused('runModels.member', `"${grant.member}" runs image "${name}": ${error.message}`, {
      cause: error,
    });
  }
  if (relative(pack.dir, image.dir) !== join('images', name) && image.manifest.runModels !== true)
    throw new RunModelsRefused(
      'runModels.member',
      `"${grant.member}" runs image "${name}" of ${image.dir}, neither one of the pack's own images nor one whose image.json says "runModels": true`,
    );
  if (image.manifest.scripted !== true)
    throw new RunModelsRefused(
      'runModels.member',
      `"${grant.member}" runs image "${name}", which is not scripted: no model is given the run-model routes`,
    );
  const bases = [];
  for (const [i, id] of grant.bases.entries()) {
    const field = `runModels.bases[${String(i)}]`;
    let peak: number;
    try {
      peak = (await definitions.chatModel(id)).serve.residentPeakGiB;
    } catch (error) {
      if (!(error instanceof DefinitionError)) throw error;
      throw new RunModelsRefused(field, `"${id}" is no chat entry of the pack or the tree: ${error.message}`, {
        cause: error,
      });
    }
    bases.push({ id, peakGiB: peak });
  }
  return { member: grant.member, commands: grant.commands, bases };
}

/** The install summary's lines for a pack's run models (R33): one for each base. */
export function runModelsSummaryLines(loaded: LoadedRunModels): string[] {
  const commands =
    loaded.commands.length === 1
      ? `its command ${loaded.commands.join('')}`
      : `its commands ${loaded.commands.join(', ')}`;
  return loaded.bases.map(
    (b) =>
      `  run models: ${loaded.member} may have asha serve files ${commands} writes, as ${b.id} (${String(b.peakGiB)} GiB)`,
  );
}

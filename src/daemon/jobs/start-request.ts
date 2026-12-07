// `POST /agent/v1/jobs`'s body read and its command's grant checked (docs/plans/archive/resource-scheduler.md R16), apart from
// the supervisor, which gives the caller as it holds it: R16's order's first two steps — the grant as a module call
// checks it, then the arguments built and the read paths checked (PluginRunner.jobArguments) — and what the job
// service then needs to start it.

import { JOB_ID_PATTERN } from './record.js';
import type { PreparedJob } from './service.js';
import type { GrantedTool } from '../modules/launch.js';
import type { JobArguments, PluginCallRequest } from '../modules/plugins.js';

/** The agent the run's token names, as a job's start needs it. */
export interface JobStarter {
  readonly channel: string;
  readonly recipe: string;
  readonly handle: string;
  /** The recipe's granted tool by wire name (`<module>__<command>`), as a module call looks it up. */
  readonly granted: (wire: string) => GrantedTool | undefined;
  readonly roots: PluginCallRequest['roots'];
  /** The team spaces its agent is a member of (model-training-team R29): a `space:` path names one of these. */
  readonly spaces: readonly string[];
  /** The engine tools of a granted command, checked at the call (model-builds R26); undefined for one with none. */
  readonly engineTools: (wire: string) => PluginCallRequest['engineTools'];
  /** Aborted when the agent has gone or the daemon is stopping. */
  readonly abandon: AbortSignal;
}

export type JobStartRequest =
  | { readonly status: typeof OK; readonly prepared: PreparedJob }
  | {
      readonly status: typeof OK;
      readonly body: { readonly ok: false; readonly reason: JobArgumentsRefusal; readonly detail: string };
    }
  | { readonly status: typeof BAD_REQUEST; readonly body: { readonly error: string; readonly reason: 'bad_request' } }
  | {
      readonly status: typeof FORBIDDEN;
      readonly body: { readonly error: string; readonly reason: 'module_forbidden' };
    };

type JobArgumentsRefusal = (JobArguments & { readonly ok: false })['reason'];

/** The HTTP statuses the start route answers (the build notes' Routes). */
const OK = 200;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
/** How much of a name the caller gave a refusal quotes, as a module call's does. */
const NAME_SHOWN = 64;

const BODY_KEYS = new Set(['module', 'command', 'arguments', 'resume']);

/** The body's four fields (R16). */
interface StartBody {
  readonly module: string;
  readonly command: string;
  readonly arguments: object;
  readonly resume?: string;
}

/** The body's four fields, or why it is not `{module, command, arguments, resume?}`. */
function bodyOf(
  body: unknown,
): { readonly ok: true; readonly body: StartBody } | { readonly ok: false; readonly error: string } {
  const refused = (error: string) => ({ ok: false, error }) as const;
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    return refused('the body is not a JSON object {module, command, arguments, resume?}');
  const fields = body as Record<string, unknown>;
  const unknown = Object.keys(fields).filter((k) => !BODY_KEYS.has(k));
  if (unknown.length > 0) return refused(`unknown field(s): ${unknown.join(', ')}`);
  const { module, command, arguments: args, resume } = fields;
  if (typeof module !== 'string' || typeof command !== 'string')
    return refused('module and command are the names of a granted pack command');
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return refused('arguments is a JSON object');
  if (resume !== undefined && (typeof resume !== 'string' || !JOB_ID_PATTERN.test(resume)))
    return refused('resume is a job id: 16 lower-case hex characters');
  return { ok: true, body: { module, command, arguments: args, ...(resume === undefined ? {} : { resume }) } };
}

/**
 * The module and command a start's body names, as its bound's detail and log line quote them (R16): each its first 64
 * characters, as a refusal quotes a name, and `?` for one the body does not give as a string.
 */
export function jobStartNames(body: unknown): { readonly module: string; readonly command: string } {
  const fields = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const name = (value: unknown): string => (typeof value === 'string' ? value.slice(0, NAME_SHOWN) : '?');
  return { module: name(fields['module']), command: name(fields['command']) };
}

/**
 * R16's first two steps for `starter`: the body read, the command granted as a module call checks it (403
 * `module_forbidden` otherwise), and its arguments built and checked by `plugins` (a refusal answered as it gives it);
 * then the start the job service is given.
 */
export async function jobStartRequest(
  starter: JobStarter,
  body: unknown,
  plugins: { jobArguments(request: PluginCallRequest): Promise<JobArguments> },
): Promise<JobStartRequest> {
  const parsed = bodyOf(body);
  if (!parsed.ok) return { status: BAD_REQUEST, body: { error: parsed.error, reason: 'bad_request' } };
  const read = parsed.body;
  const wire = `${read.module}__${read.command}`;
  const found = starter.granted(wire);
  // The grant's own module and command, as jobCaller compares them: `a__b` + `c` and `a` + `b__c` share a wire name.
  const granted =
    found?.kind === 'command' && found.module === read.module && found.tool === read.command ? found : undefined;
  if (granted === undefined)
    return {
      status: FORBIDDEN,
      body: {
        error: `${read.module.slice(0, NAME_SHOWN)}/${read.command.slice(0, NAME_SHOWN)} is not a command recipe ${starter.recipe} grants`,
        reason: 'module_forbidden',
      },
    };
  const engineTools = starter.engineTools(wire);
  const made = await plugins.jobArguments({
    agent: starter.handle,
    channel: starter.channel,
    plugin: granted.installed,
    command: granted.declaration as PluginCallRequest['command'],
    ...(engineTools === undefined ? {} : { engineTools }),
    arguments: read.arguments,
    roots: starter.roots,
    spaces: starter.spaces,
    consequential: false,
    abandon: starter.abandon,
  });
  if (!made.ok) return { status: OK, body: { ok: false, reason: made.reason, detail: made.detail } };
  return {
    status: OK,
    prepared: {
      start: {
        channel: starter.channel,
        startedBy: { recipe: starter.recipe, handle: starter.handle },
        environment: made.environment,
        jobEntry: made.jobEntry,
        command: read.command,
        timeoutMs: granted.timeoutMs,
        gpu: made.job.gpu,
        peakGiB: made.job.peakGiB,
        floorGiB: made.job.floorGiB,
        diskGiB: made.job.diskGiB,
        resumable: made.job.resumable,
        argumentsSha256: made.argumentsSha256,
        argumentsJson: made.argumentsJson,
      },
      jobArguments: made.jobs,
      fill: made.fill,
      ...(read.resume === undefined ? {} : { resume: read.resume }),
    },
  };
}

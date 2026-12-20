// A command plugin's arguments (docs/plans/archive/extension-modules.md R31): the agent supplies a JSON object its command's
// schema validates, with no unknown field; the harness builds the argument list — the fixed prefix, the options the
// manifest fixes, then each typed value in the schema's order, after its option when it declares one — as an array,
// run with no shell. A value beginning with `-` is refused for every type, so no value can add an option; a string or
// remote value beginning with `file://`, `fileb://` or `@`, by which such tools read a local file, is refused.
// A `paths` argument (docs/plans/archive/film-crew.md R24b) is a JSON array of channel files, each checked as a read `path`
// is and each a read path of the call; its option, when it declares one, is repeated before each, in the order given.
// An `engineTool` argument (docs/plans/archive/model-builds.md R26) is the daemon's: the tool's absolute path, at its place.
// A `job` or `jobs` argument (docs/plans/archive/resource-scheduler.md R15, R15a) is given at a job's start alone: a job id, or
// a JSON array of `min` to `max` distinct ones, each kept apart from the argv with its place in the list.

import { JOB_ID_PATTERN } from '../jobs/record.js';
import type { CommandArgument, CommandDeclaration } from '../../shared/modules.js';
import { normalPluginPath, spacePathProblem } from './paths.js';

/** A path argument of one call: its name, its value as the agent gave it, its mode, and whether it is read recursively. */
export interface PathArgument {
  readonly name: string;
  readonly value: string;
  readonly mode: 'read' | 'write';
  readonly recursive: boolean;
}

/**
 * A `job` argument at a job's start (resource-scheduler R15): its name, the job id given, the command it must be; for
 * one job of a `jobs` argument (R15a), its place in the list too.
 */
export interface JobArgument {
  readonly name: string;
  readonly id: string;
  readonly command: string;
  readonly index?: number;
}

export type BuiltArguments =
  | {
      readonly ok: true;
      readonly argv: readonly string[];
      readonly paths: readonly PathArgument[];
      /** Each `job` argument, at a job's start only (`forJob`). */
      readonly jobs?: readonly JobArgument[];
    }
  | { readonly ok: false; readonly field: string; readonly problem: string };

const LOCAL_FILE_FORMS = /^(file:\/\/|fileb:\/\/|@)/i;

/**
 * A `string` or `remote` value's most UTF-8 bytes, refused before its pattern runs (R31; the cleanup review's
 * R2-SECURITY-006): the manifest's pattern is matched in time linear in the value (src/shared/argument-pattern.ts),
 * and this bounds that time per call well below the request body's 1 MiB.
 */
const MAX_STRING_ARGUMENT_BYTES = 4_096;

/**
 * A `path` value's most UTF-8 bytes: macOS's PATH_MAX (`#define PATH_MAX 1024`, the SDK's sys/syslimits.h, read
 * 2026-11-04), so no path a host could open is refused. It bounds the work a refused path's detail costs to map
 * (plugins.ts, asAgentSees) — the code review's R2-SECURITY-001: unbounded, two paths of 40,000 characters each made
 * the mapping throw, and a call answered the server's generic 500 in place of its outcome.
 */
const MAX_PATH_ARGUMENT_BYTES = 1_024;

/** An `enum` argument's problem (helper of {@link valueProblem}, split out to keep its complexity down). */
function enumProblem(arg: { readonly values: readonly string[] }, value: unknown): string | undefined {
  return typeof value === 'string' && arg.values.includes(value)
    ? undefined
    : `must be one of ${arg.values.join(', ')}`;
}

/** An `integer` argument's problem (helper of {@link valueProblem}). */
function integerProblem(
  arg: { readonly minimum: number; readonly maximum: number },
  value: unknown,
): string | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return 'must be a safe integer';
  return value < arg.minimum || value > arg.maximum
    ? `must be in ${String(arg.minimum)}..${String(arg.maximum)}`
    : undefined;
}

/** A `string` or `remote` argument's problem (helper of {@link valueProblem}). */
function stringOrRemoteProblem(arg: { readonly pattern: string }, value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return 'must be a non-empty string';
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_STRING_ARGUMENT_BYTES)
    return `is ${String(bytes)} bytes, over the ${String(MAX_STRING_ARGUMENT_BYTES)} a string argument may hold`;
  if (LOCAL_FILE_FORMS.test(value))
    return 'a value beginning with file://, fileb:// or @ (a form that reads a local file) is refused';
  if (/\0/.test(value)) return 'must not hold a NUL character';
  return new RegExp(arg.pattern, 'u').test(value) ? undefined : `must match ${arg.pattern}`;
}

/** A `path` argument's problem (helper of {@link valueProblem}). */
function pathProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return 'must be a path';
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_PATH_ARGUMENT_BYTES)
    return `is ${String(bytes)} bytes, over the ${String(MAX_PATH_ARGUMENT_BYTES)} a path argument may hold`;
  if (/\0/.test(value)) return 'must not hold a NUL character';
  // A team space's path, space:<name>/<path> (model-training-team R29): its membership is the call's to check.
  if (value.startsWith('space:')) return spacePathProblem(value);
  return value.startsWith('/') ? undefined : 'must be an absolute path in /channel or /roots/<name>';
}

/**
 * A `paths` argument's problem (docs/plans/archive/film-crew.md R24b; helper of {@link valueProblem}): a list of `min` to
 * `max` values, each a `path` value naming a file below `/channel` once normalised — a list reads the channel space
 * only, so a root's file and `/channel` itself are refused here, naming the item.
 */
function pathsProblem(arg: { readonly min: number; readonly max: number }, value: unknown): string | undefined {
  const rule = `must be a list of ${String(arg.min)} to ${String(arg.max)} paths in /channel`;
  if (!Array.isArray(value)) return rule;
  if (value.length < arg.min || value.length > arg.max) return `${rule}, not ${String(value.length)}`;
  for (const [i, item] of (value as unknown[]).entries()) {
    const problem =
      typeof item === 'string' && item.startsWith('-') ? 'a value may not begin with "-"' : pathProblem(item);
    if (problem !== undefined) return `[${String(i)}] ${problem}`;
    if (!normalPluginPath(item as string).startsWith('/channel/'))
      return `[${String(i)}] must be a file in /channel: a list of paths reads the channel space only`;
  }
  return undefined;
}

/** Why one value does not fit its typed argument (R31); undefined when it does. */
function valueProblem(arg: CommandArgument, value: unknown): string | undefined {
  if (typeof value === 'string' && value.startsWith('-')) return 'a value may not begin with "-"';
  switch (arg.type) {
    case 'enum':
      return enumProblem(arg, value);
    case 'integer':
      return integerProblem(arg, value);
    case 'string':
    case 'remote':
      return stringOrRemoteProblem(arg, value);
    case 'path':
      return pathProblem(value);
    case 'paths':
      return pathsProblem(arg, value);
    case 'job':
    case 'jobs':
      // A job's argument is given at a job's start (docs/plans/archive/resource-scheduler.md R15, R16), never to a call.
      return 'is a job argument: it is given to a job, started with jobs';
    case 'engineTool':
      // The daemon supplies its value, the tool's absolute path (docs/plans/archive/model-builds.md R26), never a call.
      return "is an engineTool argument: its value is the daemon's, never a call's (model-builds R26)";
  }
}

/** One argument's tokens and its path arguments (one for a `path`, one each for a `paths`), or why its value does not fit (R31, R32). */
type OneArgument =
  | { readonly ok: false; readonly problem: string }
  | {
      readonly ok: true;
      readonly tokens: readonly string[];
      readonly paths: readonly PathArgument[];
      readonly jobs: readonly JobArgument[];
    };

/** Builds one argument's command-line tokens, after it is checked to fit its schema (helper of {@link buildArguments}). */
function buildOneArgument(name: string, arg: CommandArgument, value: unknown, forJob: boolean): OneArgument {
  // At a job's start a job argument is a job id, checked against the store by the start (R15), never a token.
  if (forJob && arg.type === 'job') {
    const job = jobArgument(name, arg.command, value);
    return 'problem' in job ? { ok: false, problem: job.problem } : { ok: true, tokens: [], paths: [], jobs: [job] };
  }
  if (forJob && arg.type === 'jobs') {
    const jobs = jobsArgument(name, arg, value);
    return 'problem' in jobs ? { ok: false, problem: jobs.problem } : { ok: true, tokens: [], paths: [], jobs };
  }
  const problem = valueProblem(arg, value);
  if (problem !== undefined) return { ok: false, problem };
  const option = arg.option === undefined ? [] : [arg.option];
  // A path is given to the command exactly as it was checked (R32), never the agent's spelling of it (B-22).
  if (arg.type === 'paths') {
    const values = value as readonly string[];
    return {
      ok: true,
      tokens: values.flatMap((v) => [...option, normalPluginPath(v)]),
      paths: values.map((v) => ({ name, value: v, mode: arg.mode, recursive: false })),
      jobs: [],
    };
  }
  if (arg.type === 'path')
    return {
      ok: true,
      tokens: [...option, normalPluginPath(value as string)],
      paths: [{ name, value: value as string, mode: arg.mode, recursive: arg.recursive }],
      jobs: [],
    };
  return { ok: true, tokens: [...option, String(value)], paths: [], jobs: [] };
}

/** An `engineTool` argument's tokens: its option, then the path the daemon supplied (helper of {@link buildArguments}). */
function engineToolTokens(
  command: string,
  name: string,
  option: string | undefined,
  tools: ReadonlyMap<string, string>,
): readonly string[] {
  const path = tools.get(name);
  if (path === undefined)
    throw new Error(
      `${command}'s engineTool argument ${name} was given no path: the daemon resolves each before it builds a call`,
    );
  return [...(option === undefined ? [] : [option]), path];
}

/** A `job` argument's value at a job's start (resource-scheduler R15): a job id, or why it is not one. */
function jobArgument(name: string, command: string, id: unknown): JobArgument | { readonly problem: string } {
  if (typeof id !== 'string' || !JOB_ID_PATTERN.test(id))
    return { problem: 'must be a job id: 16 lower-case hex characters' };
  return { name, id, command };
}

/**
 * A `jobs` argument's value at a job's start (resource-scheduler R15a): a list of `min` to `max` job ids, each checked
 * as a `job` argument's is and none given twice, each with its place; or why it is not one, naming the item.
 */
function jobsArgument(
  name: string,
  arg: { readonly command: string; readonly min: number; readonly max: number },
  value: unknown,
): readonly JobArgument[] | { readonly problem: string } {
  const rule = `must be a list of ${String(arg.min)} to ${String(arg.max)} job ids`;
  if (!Array.isArray(value)) return { problem: rule };
  const ids = value as readonly unknown[];
  if (ids.length < arg.min || ids.length > arg.max) return { problem: `${rule}, not ${String(ids.length)}` };
  const jobs: JobArgument[] = [];
  for (const [index, id] of ids.entries()) {
    const job = jobArgument(name, arg.command, id);
    if ('problem' in job) return { problem: `[${String(index)}] ${job.problem}` };
    const first = ids.indexOf(id);
    if (first !== index)
      return { problem: `[${String(index)}] is the job [${String(first)}] names: each job is given once` };
    jobs.push({ ...job, index });
  }
  return jobs;
}

/**
 * Validates the agent's arguments against the command's schema and builds the argument array (R31). Each `engineTool`
 * argument's value is the absolute path `tools` holds for it (docs/plans/archive/model-builds.md R26), which the daemon
 * resolves and checks first; one it did not supply is thrown, since no call runs without its tool.
 */
export function buildArguments(
  command: CommandDeclaration,
  args: unknown,
  tools: ReadonlyMap<string, string> = new Map(),
  options: { readonly forJob?: boolean } = {},
): BuiltArguments {
  if (typeof args !== 'object' || args === null || Array.isArray(args))
    return { ok: false, field: '', problem: 'the arguments are not a JSON object' };
  const given = args as Record<string, unknown>;
  for (const key of Object.keys(given))
    if (!Object.hasOwn(command.arguments, key))
      return { ok: false, field: key, problem: 'is not an argument this command declares' };
  for (const key of command.required)
    if (!Object.hasOwn(given, key)) return { ok: false, field: key, problem: 'is required' };
  const argv: string[] = [...command.prefix, ...command.fixed];
  const paths: PathArgument[] = [];
  const jobs: JobArgument[] = [];
  for (const [name, arg] of Object.entries(command.arguments)) {
    if (arg.type === 'engineTool' && !Object.hasOwn(given, name)) {
      argv.push(...engineToolTokens(command.name, name, arg.option, tools));
      continue;
    }
    if (!Object.hasOwn(given, name)) continue;
    const built = buildOneArgument(name, arg, given[name], options.forJob === true);
    if (!built.ok) return { ok: false, field: name, problem: built.problem };
    argv.push(...built.tokens);
    paths.push(...built.paths);
    jobs.push(...built.jobs);
  }
  return builtOf(argv, paths, jobs, options.forJob === true);
}

/** A build's answer: its job arguments only at a job's start (helper of {@link buildArguments}). */
function builtOf(
  argv: readonly string[],
  paths: readonly PathArgument[],
  jobs: readonly JobArgument[],
  forJob: boolean,
): BuiltArguments {
  return forJob ? { ok: true, argv, paths, jobs } : { ok: true, argv, paths };
}

/** A command's schema as the model is offered it (R10), re-exported for the route's own use. */

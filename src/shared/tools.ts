// Agent tools: the contract the daemon and the agent SDK share
// (docs/plans/archive/agent-tools.md R1–R5, R8, R12, R13). An image declares the tools
// it implements in images/<name>/image.json; a recipe selects, by name, from
// those and the SDK's common tools; the daemon checks the selection before
// any container starts and hands the names to the agent in its welcome. Both
// sides parse the manifest and check arguments with the functions here, so
// the daemon and the agent can never disagree about either.

/** The channel tools an agent may be offered, in the order it is offered them (`consult` since agent-calls R1). */
export const CHANNEL_TOOL_NAMES = ['reply', 'send_message', 'consult', 'list_agents', 'pass'] as const;

/**
 * Channel tools a recipe selects in its `tools`, as it selects a common tool (docs/plans/archive/agent-files.md R12): offered
 * right after `reply`, in a normal turn only. `reply_with_files` answers the user with files from /channel; `ask_user`
 * asks the user and leaves the conversation waiting for their answer (docs/plans/archive/patterns-phase-3.md R23), after
 * `reply_with_files` when both are selected.
 */
export const SELECTABLE_CHANNEL_TOOL_NAMES = ['reply_with_files', 'ask_user'] as const;

/** The tool a recipe with a launch grant is offered after its selected tools (docs/plans/archive/patterns-phase-3.md R29). */
export const LAUNCH_AGENT_TOOL_NAME = 'launch_agent';

/**
 * The decision model's tool (docs/plans/archive/decider-tool.md R10, R11): selected in a recipe's `tools` like a common tool, and
 * offered only to a recipe that declares `decisions`, its parameter `decision` limited to their names.
 */
export const DECIDE_TOOL_NAME = 'decide';

/** The gateway's bound on the tools of one model request. */
export const MAX_TOOLS = 16;

/** Tools of one request reserved for the channel tools: five, with `consult` (agent-calls R1; agent-tools R2). */
export const CHANNEL_TOOLS_RESERVED = 5;

/** A recipe's selected tools and granted module tools together: MAX_TOOLS less the channel tools' reservation (R2). */
export const MAX_SELECTED_AND_GRANTED = MAX_TOOLS - CHANNEL_TOOLS_RESERVED;

/** The tools the SDK implements for every image, which any recipe may select (R8). */
export const COMMON_TOOL_NAMES = [
  'list_files',
  'read_file',
  'write_file',
  'append_file',
  'blackboard_read',
  'blackboard_post',
  'look_at',
  'listen_to',
] as const;

export type CommonToolName = (typeof COMMON_TOOL_NAMES)[number];

/** The four file tools: a recipe that names documents selects all of them (docs/plans/archive/collaborating-agents.md R3). */
export const FILE_TOOL_NAMES = ['list_files', 'read_file', 'write_file', 'append_file'] as const;

/** /workspace's bounds (docs/plans/archive/agent-tools.md R9): the recipe's documents count toward them (collaborating-agents R2). */
export const WORKSPACE_MAX_FILES = 256;
export const WORKSPACE_MAX_BYTES = 16 * 1024 * 1024;

/** A recipe's full-text documents together, in UTF-8 bytes: they are in the system prompt on every turn (collaborating-agents R12). */
export const FULL_TEXT_MAX_BYTES = 8 * 1024;

/** A tool name the gateway accepts (and the OpenAI tool shape allows). */
export const TOOL_NAME_PATTERN = /^[a-zA-Z_]\w{0,63}$/;

/**
 * An image's name, the folder it has under `images/`: what `Definitions.image` accepts, and what each entry of an image
 * manifest's `includes` must match. It matches "alpha", "a.b" and "0-a_b" and rejects "Alpha", "-a", "a/b", ".." and "".
 */
export const IMAGE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Every reason a tool call can fail with as a tool-result error `{error: <reason>}` (R9's closed set). Nothing
 * else is returned as one: an unexpected throw fails the turn instead (R4).
 */
export const TOOL_FAILURE_REASONS = [
  'path_outside_workspace',
  'not_found',
  'not_a_file',
  'not_text',
  'file_too_large',
  'workspace_full',
  'space_full',
  'no_channel_space',
  'not_permitted',
  'entry_too_large',
  'blackboard_full',
  'invalid_arguments',
  'unknown_tool',
  'timeout',
  'turn_budget_exceeded',
  // A reply_with_files the daemon refused (docs/plans/archive/agent-files.md R12; agent-tools R9's set, amended 2026-09-30).
  'file_refused',
  // A granted module tool's call (docs/plans/archive/extension-modules.md M10): refused, held, or failed.
  'module_forbidden', // not a tool its recipe grants (R8, R29)
  'approval_required', // a consequential call, held for the user's approval (R12)
  'unknown_outcome', // a consequential call sent, and its outcome not known (R13)
  'budget_exceeded', // a metered call whose reservation would pass a cap (R18b)
  'budget_meter_unavailable', // metering.json does not parse (R18b)
  'module_unavailable', // the module could not be reached or failed (R34)
  'capability_off', // its module is not set up, so its capability is off (docs/plans/chat.md, "Capabilities")
  'input_too_large', // a plugin call's read set over 1 GiB or 10,000 files (R30)
  'output_too_large', // a plugin call's write-back over 1 GiB or 10,000 entries (R30)
  'path_refused', // a plugin call's path outside its roots, on the deny list, a link, or unreadable (R30, R32)
  // A pack command's engineTool argument whose tool failed its check at the call (docs/plans/archive/model-builds.md R26).
  'engine',
  // A laddered pack command's rung that does not fit this launch (docs/plans/archive/image-generation.md R5): refused before it runs.
  'insufficient_resources',
  // A decide call (docs/plans/archive/decider-tool.md R8, R11): the decision model's alone, never a module's answer.
  'decider_busy', // four calls already wait for the decision model (R8)
  'decider_unavailable', // the decision model is not running, exited, was given up, or is stopping (R7, R9)
] as const;

/** The reasons only the decision model answers with (R11): the module host refuses either from a module. */
const DECIDER_ONLY_REASONS: readonly ToolFailureReason[] = ['decider_busy', 'decider_unavailable'];

/**
 * The reasons a module tool may answer with: every tool failure reason but the decision model's own (decider-tool
 * R11). The module host accepts these and no other, and the module contract suite checks against the same set.
 */
export const MODULE_TOOL_FAILURE_REASONS: readonly ToolFailureReason[] = TOOL_FAILURE_REASONS.filter(
  (r) => !DECIDER_ONLY_REASONS.includes(r),
);

export type ToolFailureReason = (typeof TOOL_FAILURE_REASONS)[number];

/**
 * What an image tool does (R1, R13): `files` reads or writes the agent's files, the channel space included
 * (docs/plans/archive/nonneural-3d-modeler.md R10's `look_at` is one). `command` (runs an external command) and `network` (sends a
 * request anywhere) are never implemented by an image: such a tool is a harness plugin module
 * (docs/plans/archive/extension-modules.md R28–R33), and a recipe selecting one fails its launch.
 */
type ToolClass = 'files' | 'command' | 'network' | 'container-command';

/**
 * What a loop tool does (docs/plans/archive/coding-agent.md R7, R15): `files` reads or writes files, `container-command` runs a
 * command inside the agent's own container. A `container-command` loop tool is admitted only in an image that says
 * `"folder": true` or `"workspace": true` (docs/plans/archive/coding-team.md R12); as an image tool, in `tools`, it is a class
 * a recipe may never select.
 */
type LoopToolClass = 'files' | 'container-command';

/** A tool an image's own agent loop offers its model (coding-agent R7): the gateway admits its name; the SDK never runs it. */
interface LoopTool {
  readonly name: string;
  readonly class: LoopToolClass;
}

/**
 * A file an image vendors (coding-agent R5): downloaded at build time into asha's download cache, checked by its
 * sha256 (and, for an npm package, npm's sha512 integrity value) before the image is built with no network, and
 * staged into the build context's `vendor/` as `file`.
 */
export interface VendorFile {
  readonly name: string;
  readonly version: string;
  /** Where it is downloaded from: an https URL. */
  readonly url: string;
  /** 64 hex. */
  readonly sha256: string;
  /** npm's integrity value, base64 without its `sha512-` prefix; only for an npm package. */
  readonly sha512?: string;
  /** Its name in the build context's `vendor/`: one plain file name. */
  readonly file: string;
  readonly licence: { readonly id: string; readonly source: string };
}

/** One argument of a tool: the JSON Schema subset tools may use, so arguments are checked exactly (R3). */
interface ToolParameter {
  readonly type: 'string' | 'integer' | 'number' | 'boolean' | 'array';
  readonly description?: string;
  /** For integer and number: the least value allowed. */
  readonly minimum?: number;
  /** For integer and number: the greatest value allowed, never below `minimum` (R10's "R31's types as JSON Schema":
   * a command's integer is offered with both its bounds; the cleanup review's R2-SEM-104). */
  readonly maximum?: number;
  /** For string: the only values allowed. */
  readonly enum?: readonly string[];
  /** For array: every element's schema, itself never an array (one level of nesting is all a tool asks). */
  readonly items?: ToolParameter;
  /** For array: the least and the greatest length allowed (docs/plans/archive/nonneural-3d-modeler.md R10's `paths`). */
  readonly minItems?: number;
  readonly maxItems?: number;
}

/** A tool's arguments: an object with exactly these properties; any other key is invalid. */
export interface ToolParameters {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, ToolParameter>>;
  readonly required?: readonly string[];
}

/** One tool an image implements, as its manifest declares it. */
export interface ImageToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParameters;
  readonly class: ToolClass;
  /** Bound on one call of the handler (R5), at most MAX_IMAGE_TOOL_TIMEOUT_MS. */
  readonly timeoutMs: number;
}

/** images/<name>/image.json. Closed: no `services` key until a plan adds harness services (R12). */
export interface ImageManifest {
  readonly tools: readonly ImageToolDeclaration[];
  /**
   * Tools the image passes only in its own model calls, to get a structured answer back (the memory image's
   * `save_facts`): never offered on the channel, never run by the SDK. The gateway admits them from this image's
   * agents. Optional in the file; [] when absent.
   */
  readonly answerTools: readonly string[];
  /**
   * The image keeps users' memory (docs/plans/archive/extension-modules.md R25's field, added by agent-persistence R1): a
   * recipe may persist "memory" only on such an image. Optional in the file, only `true`; false when absent.
   */
  readonly keepsMemory: boolean;
  /**
   * The image implements the per-user erase mode, `erase-user --channel <c> --user <u>` (agent-persistence R1, R16);
   * the build stamps it as the label `asha.erase-user=true`. Optional in the file, only `true`; false when absent.
   */
  readonly eraseUser: boolean;
  /**
   * The layout version of the state the image keeps (agent-persistence R12), a positive integer the build stamps as
   * the label `asha.state-schema`; saved state of another schema is refused. null when absent (recorded as "none").
   */
  readonly stateSchema: number | null;
  /**
   * The image's agent is a script that sends no tool to a model (docs/plans/archive/film-crew.md decision 48): its recipe's
   * selected and granted tools are the commands the script calls, never a model request's tools, so they are not held
   * to MAX_SELECTED_AND_GRANTED. Optional in the file, only `true`; absent when absent.
   */
  readonly scripted?: true;
  /**
   * A pack's `runModels` may name this image's member though the image is not the pack's own (docs/plans/archive/model-training-team.md
   * R33, Answered 60): the tree's director, which both the model training pack and its twin run. Only `true`, and only
   * beside `scripted`; absent when absent.
   */
  readonly runModels?: true;
  /**
   * The image works on a folder the user names (docs/plans/archive/coding-agent.md R10): only then may a `loopTools` entry be
   * of class `container-command` (R15; or in a `workspace` image, coding-team R12). Optional in the file, only `true`;
   * absent when absent.
   */
  readonly folder?: true;
  /**
   * The image is a coding team's model member (docs/plans/archive/coding-team.md R11): it works in the team's workspace volume,
   * never on the user's folder, so it is refused beside `folder`; like `folder` it admits a `container-command` loop
   * tool (R12). Optional in the file, a boolean (absent: false); present here only when true.
   */
  readonly workspace?: true;
  /**
   * The tools the image's own agent loop offers its model (coding-agent R7): the gateway admits these names in this
   * image's agents' chat requests, and they count toward MAX_SELECTED_AND_GRANTED; the SDK never runs one. Absent: none.
   */
  readonly loopTools?: readonly LoopTool[];
  /** The files the image vendors (coding-agent R5), staged into its build context's `vendor/`. Absent: none. */
  readonly vendor?: readonly VendorFile[];
  /**
   * The other images of the same tree whose compiled code this image runs: the build context holds each one's
   * `dist/images/<name>` as `app/images/<name>`, beside the image's own, and the source digest sees every file of it.
   * Only that folder: not the included image's image.json, Dockerfile or vendored files, and not what it includes
   * itself, which this image lists too if it runs it. Nothing of the included image is granted or run: this
   * manifest alone decides the image's tools and rights. A non-empty list of names, none twice and never the image
   * itself; absent: none.
   */
  readonly includes?: readonly string[];
}

const MAX_IMAGE_TOOL_TIMEOUT_MS = 60_000;

/** An image manifest is missing or malformed. Names the file and the offending key. */
export class ImageManifestInvalid extends Error {
  constructor(
    readonly file: string,
    readonly problem: string,
  ) {
    super(`${file}: ${problem}`);
    this.name = 'ImageManifestInvalid';
  }
}

/** A tool's parameter schema uses something outside ToolParameters. */
export class ToolSchemaInvalid extends Error {
  constructor(readonly problem: string) {
    super(problem);
    this.name = 'ToolSchemaInvalid';
  }
}

type Obj = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether `minimum` or `maximum` is valid on a schema of `type` (ToolParameter's rule: a number, only on an integer
 * or number). Extracted for the same reason as `isValidEnum`: one `&&` at the call site, not this `||`-and-`&&` mix. */
function isValidBound(type: string, bound: unknown): bound is number {
  return typeof bound === 'number' && (type === 'integer' || type === 'number');
}

/** One schema's `minimum` and `maximum`, each checked by {@link isValidBound} and the maximum never below the
 * minimum; throws ToolSchemaInvalid naming the key. Extracted out of `parseToolParameterSchema` to keep its
 * cognitive complexity down (sonarjs/cognitive-complexity). */
function parseBounds(where: string, type: string, raw: Obj): Pick<ToolParameter, 'minimum' | 'maximum'> {
  const minimum = raw['minimum'];
  if (minimum !== undefined && !isValidBound(type, minimum)) {
    throw new ToolSchemaInvalid(`${where}.minimum must be a number, on an integer or number`);
  }
  const maximum = raw['maximum'];
  if (maximum !== undefined && !isValidBound(type, maximum)) {
    throw new ToolSchemaInvalid(`${where}.maximum must be a number, on an integer or number`);
  }
  if (minimum !== undefined && maximum !== undefined && maximum < minimum) {
    throw new ToolSchemaInvalid(`${where}.maximum must be at least its minimum, ${String(minimum)}`);
  }
  return { ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) };
}

/** Whether `values` is a valid `enum` on a schema of `type` (ToolParameter's rule: a non-empty list of strings,
 * only on a string). Extracted so `parseToolParameterSchema`'s `if` is one `&&`, not this mixed `||`-and-`&&` chain
 * (part of what made its cognitive complexity 16, sonarjs/cognitive-complexity). */
function isValidEnum(type: string, values: unknown): values is string[] {
  return type === 'string' && Array.isArray(values) && values.length > 0 && values.every((v) => typeof v === 'string');
}

/** One `properties.<name>` schema, checked against the ToolParameter subset; throws ToolSchemaInvalid naming the
 * key. Extracted out of `parseToolParameters`'s loop, the largest part of its cognitive complexity
 * (sonarjs/cognitive-complexity). */
function parseToolParameterSchema(where: string, raw: unknown): ToolParameter {
  if (!isObject(raw)) throw new ToolSchemaInvalid(`${where} must be an object`);
  for (const key of Object.keys(raw)) {
    if (!['type', 'description', 'minimum', 'maximum', 'enum', 'items', 'minItems', 'maxItems'].includes(key))
      throw new ToolSchemaInvalid(`unknown field ${where}.${key}`);
  }
  const type = raw['type'];
  if (type !== 'string' && type !== 'integer' && type !== 'number' && type !== 'boolean' && type !== 'array') {
    throw new ToolSchemaInvalid(`${where}.type must be "string", "integer", "number", "boolean" or "array"`);
  }
  const description = raw['description'];
  if (description !== undefined && typeof description !== 'string')
    throw new ToolSchemaInvalid(`${where}.description must be a string`);
  const bounds = parseBounds(where, type, raw);
  const values = raw['enum'];
  if (values !== undefined && !isValidEnum(type, values)) {
    throw new ToolSchemaInvalid(`${where}.enum must be a non-empty list of strings, on a string`);
  }
  return {
    type,
    ...(description === undefined ? {} : { description }),
    ...bounds,
    ...(values === undefined ? {} : { enum: values }),
    ...parseItems(where, type, raw),
    ...parseItemBounds(where, type, raw),
  };
}

/** An array's `items`: their own schema, never an array itself (one level of nesting is all a tool asks). */
function parseItems(where: string, type: string, raw: Obj): { items?: ToolParameter } {
  const items = raw['items'];
  if (items === undefined) return {};
  if (type !== 'array') throw new ToolSchemaInvalid(`${where}.items belongs on an array`);
  const parsed = parseToolParameterSchema(`${where}.items`, items);
  if (parsed.type === 'array') throw new ToolSchemaInvalid(`${where}.items.type must not be "array"`);
  return { items: parsed };
}

/** An array's `minItems`/`maxItems`, only on an array, as `items` is (a bound elsewhere would do nothing), each a
 * positive integer, the max never below the min (helper of {@link parseToolParameterSchema}). */
function parseItemBounds(where: string, type: string, raw: Obj): { minItems?: number; maxItems?: number } {
  const min = raw['minItems'];
  const max = raw['maxItems'];
  if (min === undefined && max === undefined) return {};
  if (type !== 'array')
    throw new ToolSchemaInvalid(`${where}.${min === undefined ? 'maxItems' : 'minItems'} belongs on an array`);
  const bad = (which: string): never => {
    throw new ToolSchemaInvalid(`${where}.${which} must be a positive integer`);
  };
  if (min !== undefined && (!Number.isInteger(min) || (min as number) < 1)) bad('minItems');
  if (max !== undefined && (!Number.isInteger(max) || (max as number) < 1)) bad('maxItems');
  if (min !== undefined && max !== undefined && (max as number) < (min as number))
    throw new ToolSchemaInvalid(`${where}.maxItems must not be below minItems`);
  return {
    ...(min === undefined ? {} : { minItems: min as number }),
    ...(max === undefined ? {} : { maxItems: max as number }),
  };
}

/** Checks a parameters schema is exactly the ToolParameters subset; throws ToolSchemaInvalid naming the key. */
export function parseToolParameters(raw: unknown): ToolParameters {
  if (!isObject(raw)) throw new ToolSchemaInvalid('parameters must be an object');
  for (const key of Object.keys(raw)) {
    if (!['type', 'properties', 'required'].includes(key))
      throw new ToolSchemaInvalid(`unknown field parameters.${key}`);
  }
  if (raw['type'] !== 'object') throw new ToolSchemaInvalid('parameters.type must be "object"');
  const properties = raw['properties'];
  if (!isObject(properties)) throw new ToolSchemaInvalid('parameters.properties must be an object');
  // fromEntries defines each key: `parsed[name] = …` on `__proto__`, which JSON.parse makes an own key, set the
  // prototype of `parsed` instead, and the property vanished.
  const parsed: Readonly<Record<string, ToolParameter>> = Object.fromEntries(
    Object.entries(properties).map(([name, schema]) => [
      name,
      parseToolParameterSchema(`parameters.properties.${name}`, schema),
    ]),
  );
  const required = raw['required'];
  if (required !== undefined) {
    // Its own keys only: `r in parsed` held for toString, constructor and every name Object.prototype has (the
    // cleanup review's R2-DESIGN-024, the same check in a command's `required`).
    if (!Array.isArray(required) || !required.every((r) => typeof r === 'string' && Object.hasOwn(parsed, r))) {
      throw new ToolSchemaInvalid('parameters.required must list properties it declares');
    }
  }
  return { type: 'object', properties: parsed, ...(required === undefined ? {} : { required: required as string[] }) };
}

/** Whether `value` is of `schema`'s JSON type (R3) — extracted out of `argumentsProblem`'s nested ternary chain
 * (sonarjs/no-nested-conditional), the largest part of that function's cognitive complexity. */
function matchesType(schema: ToolParameter, value: unknown): boolean {
  switch (schema.type) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      // A safe integer only: 1e20 or 2**53 is an integer no file offset can take (review finding 2).
      return typeof value === 'number' && Number.isSafeInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'array':
      return (
        Array.isArray(value) &&
        (schema.items === undefined || value.every((v) => matchesType(schema.items as ToolParameter, v)))
      );
  }
}

/** The name `argumentsProblem` uses for a schema's type in its error message. */
function typeName(schema: ToolParameter): string {
  return schema.type === 'integer' ? 'a safe integer' : `a ${schema.type}`;
}

/** The array's length and each element's own value against `items`, beside the per-value one (helper of
 * {@link valueProblem}; an element is never an array, so this goes one level). */
function itemsProblem(key: string, schema: ToolParameter, value: unknown): string | null {
  if (schema.type !== 'array' || !Array.isArray(value)) return null;
  if (schema.minItems !== undefined && value.length < schema.minItems)
    return `argument "${key}" must have at least ${String(schema.minItems)} item(s)`;
  if (schema.maxItems !== undefined && value.length > schema.maxItems)
    return `argument "${key}" must have at most ${String(schema.maxItems)} item(s)`;
  const { items } = schema;
  if (items === undefined) return null;
  for (const [i, element] of value.entries()) {
    const problem = valueProblem(`${key}[${String(i)}]`, items, element);
    if (problem !== null) return problem;
  }
  return null;
}

/** Why `value`, already of `schema`'s type, is below its minimum, above its maximum or outside its enum, or null
 * (helper of {@link argumentsProblem}, split out to keep its cognitive complexity down). */
function valueProblem(key: string, schema: ToolParameter, value: unknown): string | null {
  if (schema.minimum !== undefined && (value as number) < schema.minimum)
    return `argument "${key}" must be at least ${String(schema.minimum)}`;
  if (schema.maximum !== undefined && (value as number) > schema.maximum)
    return `argument "${key}" must be at most ${String(schema.maximum)}`;
  if (schema.enum !== undefined && !schema.enum.includes(value as string))
    return `argument "${key}" must be one of ${schema.enum.join(', ')}`;
  return itemsProblem(key, schema, value);
}

/**
 * Why `args` do not match `parameters` — a missing required key, an unknown key, a wrong type, a value below
 * its minimum, above its maximum or outside its enum, an array of the wrong length or with such an element — or null
 * when they match (R3's `invalid_arguments`).
 */
export function argumentsProblem(parameters: ToolParameters, args: unknown): string | null {
  if (!isObject(args)) return 'the arguments are not a JSON object';
  for (const key of parameters.required ?? []) {
    // Own keys only, in both checks: `in` and a plain lookup also find toString, constructor and every other name
    // Object.prototype has (the code review's R1-DESIGN-004; parseToolParameters' `required` holds the same).
    if (!Object.hasOwn(args, key)) return `missing required argument "${key}"`;
  }
  for (const [key, value] of Object.entries(args)) {
    const schema = Object.hasOwn(parameters.properties, key) ? parameters.properties[key] : undefined;
    if (schema === undefined) return `unknown argument "${key}"`;
    if (!matchesType(schema, value)) return `argument "${key}" must be ${typeName(schema)}`;
    const problem = valueProblem(key, schema, value);
    if (problem !== null) return problem;
  }
  return null;
}

/** A schema object `obj` has exactly `keys`: every failure names the file and `where`. */
function checkClosedKeys(file: string, where: string, obj: Obj, keys: readonly string[]): void {
  for (const key of Object.keys(obj))
    if (!keys.includes(key)) throw new ImageManifestInvalid(file, `unknown field ${where}.${key}`);
  for (const key of keys) if (!(key in obj)) throw new ImageManifestInvalid(file, `missing field ${where}.${key}`);
}

function isToolClass(value: unknown): value is ToolClass {
  return value === 'files' || value === 'command' || value === 'network' || value === 'container-command';
}

function isValidImageToolTimeoutMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_IMAGE_TOOL_TIMEOUT_MS;
}

/** One `tools[i]` entry of an image manifest. Extracted out of `parseImageManifest`'s `.map()` callback, whose
 * cognitive complexity this was (sonarjs/cognitive-complexity); `names` is the whole manifest's, so a name declared
 * twice across different tools is still caught. */
function parseImageTool(file: string, names: Set<string>, tool: unknown, i: number): ImageToolDeclaration {
  const where = `tools[${String(i)}]`;
  if (!isObject(tool)) throw new ImageManifestInvalid(file, `${where} must be an object`);
  checkClosedKeys(file, where, tool, ['name', 'description', 'parameters', 'class', 'timeoutMs']);
  const name = tool['name'];
  if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name))
    throw new ImageManifestInvalid(file, `${where}.name must match ${String(TOOL_NAME_PATTERN)}`);
  if (names.has(name)) throw new ImageManifestInvalid(file, `${where}.name "${name}" is declared twice`);
  names.add(name);
  const description = tool['description'];
  if (typeof description !== 'string' || description === '')
    throw new ImageManifestInvalid(file, `${where}.description must be a non-empty string`);
  const toolClass = tool['class'];
  if (!isToolClass(toolClass))
    throw new ImageManifestInvalid(file, `${where}.class must be "files", "command", "network" or "container-command"`);
  const timeoutMs = tool['timeoutMs'];
  if (!isValidImageToolTimeoutMs(timeoutMs))
    throw new ImageManifestInvalid(
      file,
      `${where}.timeoutMs must be an integer in 1..${String(MAX_IMAGE_TOOL_TIMEOUT_MS)}`,
    );
  let parameters: ToolParameters;
  try {
    parameters = parseToolParameters(tool['parameters']);
  } catch (error) {
    if (!(error instanceof ToolSchemaInvalid)) throw error;
    throw new ImageManifestInvalid(file, `${where}.${error.problem}`);
  }
  return { name, description, parameters, class: toolClass, timeoutMs };
}

/**
 * Parses images/<name>/image.json; every schema is closed, and every failure names the file and the key. `image` is the
 * image's own name, given by a reader that knows it (the daemon, which read the file for that image), so that an
 * `includes` of the image itself is refused; the agent in its container, which reads the same file, gives none.
 */
export function parseImageManifest(raw: unknown, file: string, image?: string): ImageManifest {
  if (!isObject(raw)) throw new ImageManifestInvalid(file, 'top level must be an object');
  for (const key of Object.keys(raw)) {
    if (
      ![
        'tools',
        'answerTools',
        'keepsMemory',
        'eraseUser',
        'stateSchema',
        'scripted',
        'runModels',
        'folder',
        'workspace',
        'loopTools',
        'vendor',
        'includes',
      ].includes(key)
    )
      throw new ImageManifestInvalid(file, `unknown field ${key}`);
  }
  const tools = raw['tools'];
  if (!Array.isArray(tools))
    throw new ImageManifestInvalid(file, 'missing field tools (a list; [] for an image with no tools of its own)');
  const names = new Set<string>();
  const declared = {
    tools: tools.map((tool: unknown, i) => parseImageTool(file, names, tool, i)),
  };
  const answers = raw['answerTools'] ?? [];
  if (!Array.isArray(answers)) throw new ImageManifestInvalid(file, 'answerTools must be a list of tool names');
  answers.forEach((name: unknown, i) => {
    if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name))
      throw new ImageManifestInvalid(file, `answerTools[${String(i)}] must match ${String(TOOL_NAME_PATTERN)}`);
    if (names.has(name)) throw new ImageManifestInvalid(file, `answerTools[${String(i)}] "${name}" is declared twice`);
    names.add(name);
  });
  const keepsMemory = onlyTrue(raw, file, 'keepsMemory', 'an image that keeps no memory');
  const eraseUser = onlyTrue(raw, file, 'eraseUser', 'an image with no erase mode');
  const stateSchema = raw['stateSchema'];
  if (
    stateSchema !== undefined &&
    !(typeof stateSchema === 'number' && Number.isInteger(stateSchema) && stateSchema > 0)
  ) {
    throw new ImageManifestInvalid(file, 'stateSchema must be a positive integer');
  }
  const scriptedFlags = scriptedAndRunModels(raw, file);
  const { folder, workspace } = whereItWorks(raw, file);
  const loopTools = parseLoopTools(file, names, raw['loopTools'], folder || workspace);
  const vendor = raw['vendor'] === undefined ? undefined : parseVendor(file, raw['vendor']);
  const includes = parseIncludes(file, raw['includes'], image);
  return {
    ...declared,
    answerTools: answers as string[],
    keepsMemory,
    eraseUser,
    stateSchema: stateSchema ?? null,
    ...scriptedFlags,
    ...(folder ? { folder } : {}),
    ...(workspace ? { workspace } : {}),
    ...(loopTools === undefined ? {} : { loopTools }),
    ...(vendor === undefined ? {} : { vendor }),
    ...(includes === undefined ? {} : { includes }),
  };
}

/**
 * `includes`: a non-empty list of the names of other images of the same tree (each matching IMAGE_NAME_PATTERN), none
 * twice and, when `image` is given, never that image itself. Undefined when the key is absent; whether each image is
 * in the tree is the loader's to say (`Definitions.image`), since this file knows no tree.
 */
function parseIncludes(file: string, raw: unknown, image: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ImageManifestInvalid(file, 'includes must be a list of image names');
  if (raw.length === 0)
    throw new ImageManifestInvalid(file, 'includes is an empty list (omit it for an image that includes none)');
  const seen = new Set<string>();
  return raw.map((entry: unknown, i): string => {
    const where = `includes[${String(i)}]`;
    if (typeof entry !== 'string' || !IMAGE_NAME_PATTERN.test(entry))
      throw new ImageManifestInvalid(file, `${where} must be an image name matching ${String(IMAGE_NAME_PATTERN)}`);
    if (entry === image)
      throw new ImageManifestInvalid(file, `${where} "${entry}" is the image itself, which its context always holds`);
    if (seen.has(entry)) throw new ImageManifestInvalid(file, `${where} "${entry}" is listed twice`);
    seen.add(entry);
    return entry;
  });
}

/**
 * `scripted` (film-crew decision 48) and `runModels` (model-training-team R33, Answered 60), each only `true`, and
 * `runModels` only beside `scripted`: no model is given the run-model routes.
 */
function scriptedAndRunModels(
  raw: Record<string, unknown>,
  file: string,
): { readonly scripted?: true; readonly runModels?: true } {
  const scripted = onlyTrue(raw, file, 'scripted', 'an image whose agent calls a model');
  const runModels = onlyTrue(raw, file, 'runModels', 'an image no pack may give the run-model routes');
  if (runModels && !scripted)
    throw new ImageManifestInvalid(
      file,
      'runModels is only for a scripted image: no model is given the run-model routes (docs/plans/archive/model-training-team.md R33)',
    );
  return { ...(scripted ? { scripted } : {}), ...(runModels ? { runModels } : {}) };
}

/**
 * `folder` (coding-agent R10), only `true`, and `workspace` (coding-team R11), a boolean, never both true: an image
 * works on the user's folder or in a team's workspace, never both.
 */
function whereItWorks(raw: Record<string, unknown>, file: string): { folder: boolean; workspace: boolean } {
  const folder = onlyTrue(raw, file, 'folder', 'an image that works on no folder');
  const workspace = raw['workspace'];
  if (workspace !== undefined && typeof workspace !== 'boolean')
    throw new ImageManifestInvalid(file, 'workspace must be true or false');
  if (folder && workspace === true)
    throw new ImageManifestInvalid(
      file,
      `workspace and folder are both true: an image works on the user's folder ("folder") or in a team's workspace ("workspace"), never both (docs/plans/archive/coding-team.md R11)`,
    );
  return { folder, workspace: workspace === true };
}

/** An object's keys are exactly `required` and some of `optional`; else ImageManifestInvalid naming the first other. */
function closedKeys(
  file: string,
  where: string,
  o: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  for (const key of Object.keys(o)) {
    if (!required.includes(key) && !optional.includes(key))
      throw new ImageManifestInvalid(file, `${where} has an unknown field ${key}`);
  }
  for (const key of required) {
    if (!Object.hasOwn(o, key)) throw new ImageManifestInvalid(file, `${where} is missing ${key}`);
  }
}

/**
 * `loopTools` (docs/plans/archive/coding-agent.md R7, R15): a list of closed `{name, class}`, each name a tool name declared
 * nowhere else in the manifest, its class `files` or `container-command` — the second only in a `"folder": true` or a
 * `"workspace": true` image (docs/plans/archive/coding-team.md R12). Undefined when the key is absent.
 */
function parseLoopTools(file: string, names: Set<string>, raw: unknown, commands: boolean): LoopTool[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new ImageManifestInvalid(file, 'loopTools must be a list of {name, class}');
  return raw.map((entry: unknown, i): LoopTool => {
    const where = `loopTools[${String(i)}]`;
    if (!isObject(entry)) throw new ImageManifestInvalid(file, `${where} must be an object {name, class}`);
    closedKeys(file, where, entry, ['name', 'class']);
    const name = entry['name'];
    if (typeof name !== 'string' || !TOOL_NAME_PATTERN.test(name))
      throw new ImageManifestInvalid(file, `${where}.name must match ${String(TOOL_NAME_PATTERN)}`);
    if (names.has(name)) throw new ImageManifestInvalid(file, `${where}.name "${name}" is declared twice`);
    names.add(name);
    const toolClass = entry['class'];
    if (toolClass !== 'files' && toolClass !== 'container-command')
      throw new ImageManifestInvalid(file, `${where}.class must be "files" or "container-command"`);
    if (toolClass === 'container-command' && !commands)
      throw new ImageManifestInvalid(
        file,
        `${where}.class "container-command" is admitted only in an image that says "folder": true or "workspace": true (docs/plans/archive/coding-agent.md R15, docs/plans/archive/coding-team.md R12)`,
      );
    return { name, class: toolClass };
  });
}

/** A vendored file's sha256 (64 lowercase hex) and npm sha512 integrity value (base64 of 64 bytes, without its prefix). */
const SHA256_HEX = /^[0-9a-f]{64}$/;
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/;
/** A vendored file's name in the build context's `vendor/`: one plain name, never a path or a hidden file. */
const VENDOR_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/**
 * `vendor` (docs/plans/archive/coding-agent.md R5): a list of closed `{name, version, url, sha256, sha512?, file, licence: {id,
 * source}}`, each `url` https, each `file` a plain name used once.
 */
function parseVendor(file: string, raw: unknown): VendorFile[] {
  if (!Array.isArray(raw)) throw new ImageManifestInvalid(file, 'vendor must be a list of vendored files');
  const files = new Set<string>();
  return raw.map((entry: unknown, i): VendorFile => {
    const where = `vendor[${String(i)}]`;
    if (!isObject(entry)) throw new ImageManifestInvalid(file, `${where} must be an object`);
    closedKeys(file, where, entry, ['name', 'version', 'url', 'sha256', 'file', 'licence'], ['sha512']);
    const text = (key: string): string => {
      const value = entry[key];
      if (typeof value !== 'string' || value === '')
        throw new ImageManifestInvalid(file, `${where}.${key} must be a non-empty string`);
      return value;
    };
    const url = text('url');
    if (!url.startsWith('https://')) throw new ImageManifestInvalid(file, `${where}.url must be an https URL`);
    const sha256 = text('sha256');
    if (!SHA256_HEX.test(sha256)) throw new ImageManifestInvalid(file, `${where}.sha256 must be 64 lowercase hex`);
    const sha512 = entry['sha512'] === undefined ? undefined : text('sha512');
    if (sha512 !== undefined && !SHA512_BASE64.test(sha512))
      throw new ImageManifestInvalid(file, `${where}.sha512 must be npm's sha512 integrity value in base64`);
    const name = text('file');
    if (!VENDOR_FILE_NAME.test(name))
      throw new ImageManifestInvalid(file, `${where}.file must match ${String(VENDOR_FILE_NAME)}`);
    if (files.has(name)) throw new ImageManifestInvalid(file, `${where}.file "${name}" is vendored twice`);
    files.add(name);
    const licence = entry['licence'];
    if (!isObject(licence)) throw new ImageManifestInvalid(file, `${where}.licence must be an object {id, source}`);
    closedKeys(file, `${where}.licence`, licence, ['id', 'source']);
    const { id, source } = licence;
    if (typeof id !== 'string' || id === '' || typeof source !== 'string' || source === '')
      throw new ImageManifestInvalid(file, `${where}.licence's id and source must be non-empty strings`);
    return {
      name: text('name'),
      version: text('version'),
      url,
      sha256,
      ...(sha512 === undefined ? {} : { sha512 }),
      file: name,
      licence: { id, source },
    };
  });
}

/** An image manifest's optional flag `key`: true when it is `true`, false when absent, refused otherwise. */
function onlyTrue(raw: Record<string, unknown>, file: string, key: string, omitFor: string): boolean {
  const value = raw[key];
  if (value !== undefined && value !== true)
    throw new ImageManifestInvalid(file, `${key} must be true (omit it for ${omitFor})`);
  return value === true;
}

/** A module command's name does not make a valid wire name. */
export class ModuleToolNameInvalid extends Error {
  constructor(
    readonly module: string,
    readonly command: string,
    detail: string,
  ) {
    super(`module tool ${module}/${command}: ${detail}`);
    this.name = 'ModuleToolNameInvalid';
  }
}

const MODULE_PART = /^[a-z][a-z0-9_]*$/;

/**
 * The name the model sees for a granted module command (R2): `<module>__<command>`, since the gateway's pattern
 * has no `/` (the allow list keeps `<module>/<command>`, docs/plans/archive/extension-modules.md R29).
 */
export function moduleToolWireName(module: string, command: string): string {
  if (!MODULE_PART.test(module))
    throw new ModuleToolNameInvalid(module, command, `the module name must match ${String(MODULE_PART)}`);
  if (!MODULE_PART.test(command))
    throw new ModuleToolNameInvalid(module, command, `the command name must match ${String(MODULE_PART)}`);
  const wire = `${module}__${command}`;
  if (wire.length > 64)
    throw new ModuleToolNameInvalid(
      module,
      command,
      `its wire name ${wire} is ${String(wire.length)} characters, over 64`,
    );
  return wire;
}

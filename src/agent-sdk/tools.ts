// An agent's own tools (docs/plans/archive/agent-tools.md R1, R3–R5, R8): the tools its
// recipe selects — the SDK's common tools and its image's — offered after the
// channel tools, and run for the model inside decide()'s tool rounds. Every
// call is bounded (R5); its arguments are checked against the tool's schema
// before its handler runs (R3); an expected failure goes back to the model as
// `{error: <reason>}` and is logged as `tool.failed`, never swallowed and never
// ending the turn; an unexpected throw is logged as `tool.crashed` and fails
// the turn (R4). A turn's results carry at most 16 KiB of content (R3).

import { createHash } from 'node:crypto';

import { MAX_CHAT_AUDIO, MAX_CHAT_IMAGES, type ToolCall, type ToolDefinition } from '../shared/protocol.js';
import {
  argumentsProblem,
  parseToolParameters,
  type CommonToolName,
  type ImageManifest,
  type ImageToolDeclaration,
  type ToolFailureReason,
  type ToolParameters,
} from '../shared/tools.js';
import { present } from '../shared/assert-present.js';
import type { AgentLog } from './log.js';

/** Content one tool result may carry (R3). */
const MAX_RESULT_BYTES = 8 * 1024;
/** Content the results of one turn may carry together (R3). */
const MAX_TURN_RESULT_BYTES = 16 * 1024;
/** Own-tool rounds per turn, counted apart from list_agents' rounds (R3). */
export const MAX_TOOL_ROUNDS = 6;

/**
 * What a handler returns: a value, sent to the model as its JSON, or an expected failure. The turn budget and
 * the 8 KiB bound count the value's JSON as sent — every byte that enters the model's context (R3; counted as
 * stored text until review finding 4, 2026-09-27).
 */
export type ToolOutcome =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: ToolFailureReason };

/** Runs one call. `signal` aborts when the call's bound passes; the handler should stop its work then. An image
 * tool's handler returns the same shape as any other: its value must serialize to at most 8 KiB. */
export type ImageToolHandler = (args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolOutcome>;

/** One runnable tool: what the model is offered, how its arguments are checked, its bound and its handler. */
export interface ToolImplementation {
  readonly definition: ToolDefinition;
  readonly parameters: ToolParameters;
  readonly timeoutMs: number;
  readonly run: (args: Readonly<Record<string, unknown>>, signal: AbortSignal) => Promise<ToolOutcome>;
}

export const ok = (value: unknown): ToolOutcome => ({ ok: true, value });

/**
 * `JSON.stringify`'s declared type claims it always returns `string`; at runtime it returns `undefined` for a
 * value JSON cannot represent (`undefined` itself, a function, a symbol) — the hole this corrects.
 */
function stringifyMaybe(value: unknown): string | undefined {
  return JSON.stringify(value);
}

function toJsonOrNull(value: unknown): string {
  return stringifyMaybe(value) ?? 'null';
}

/** The bytes a value takes in the model's context: its JSON, as the tool message carries it. */
export function resultBytes(value: unknown): number {
  return Buffer.byteLength(toJsonOrNull(value), 'utf8');
}
export const failed = (reason: ToolFailureReason): ToolOutcome => ({ ok: false, reason });

/** A tool handler threw: the turn fails (R4). Carries the tool and the handler's error as its cause. */
export class ToolCrashed extends Error {
  constructor(
    readonly tool: string,
    options: ErrorOptions,
  ) {
    super(
      `tool ${tool} crashed: ${options.cause instanceof Error ? options.cause.message : String(options.cause)}`,
      options,
    );
    this.name = 'ToolCrashed';
  }
}

/** The image's tools and handlers do not match, or the welcome selected a tool the agent does not have: the agent cannot start (R1). */
export class AgentToolsInvalid extends Error {
  constructor(detail: string) {
    super(`the agent's tools are invalid: ${detail}`);
    this.name = 'AgentToolsInvalid';
  }
}

/** The content a turn's tool results have carried so far. One per turn. */
export class TurnBudget {
  used = 0;
  /** The image paths attached this turn (docs/plans/archive/nonneural-3d-modeler.md R10), by `look_at`; the next model call carries them. */
  readonly images: string[] = [];
  /** The WAV paths attached this turn (docs/plans/archive/film-crew.md R35), by `listen_to`; the next model call carries them. */
  readonly audio: string[] = [];
}

/** The own tools of one agent, as decide() uses them. */
export interface TurnTools {
  /** The definitions offered to the model after the channel tools, in the recipe's order. */
  readonly definitions: readonly ToolDefinition[];
  /** Runs one call and returns the tool message's content: the result, or `{"error": <reason>}`. Throws ToolCrashed. */
  run(call: ToolCall, budget: TurnBudget): Promise<string>;
}

/** No own tools: every call but a channel tool is answered `unknown_tool`. decide()'s default, for the routing eval, which runs no agent. */
export const NO_OWN_TOOLS: TurnTools = {
  definitions: [],
  run: () => Promise.resolve(JSON.stringify({ error: 'unknown_tool' })),
};

/** The common tools as the model sees them (R8–R10; look_at, 3d-modeler R10; listen_to, film-crew R35). */
export const COMMON_TOOL_DEFINITIONS: Readonly<Record<CommonToolName, ToolDefinition>> = {
  list_files: tool(
    'list_files',
    'List one directory of your files: /workspace (yours; a relative path is under it) or /channel (shared with every agent on the channel). Not recursive. Returns JSON {entries: [{name, type: file|dir|link|other, size}], next_after?}; pass next_after as `after` for the rest.',
    {
      path: { type: 'string', description: 'The directory, e.g. "." or "/workspace/notes"' },
      after: { type: 'string', description: 'List only names after this one (from next_after)' },
    },
    ['path'],
  ),
  read_file: tool(
    'read_file',
    'Read a text file from /workspace or /channel, at most 8 KiB at a time. Returns JSON {content, size, next_offset?}; pass next_offset as `offset` to read on.',
    {
      path: { type: 'string', description: 'The file, e.g. "notes.txt"' },
      offset: { type: 'integer', minimum: 0, description: 'Byte to start at (default 0)' },
      length: { type: 'integer', minimum: 1, description: 'Bytes to read, at most 8192 (the default)' },
    },
    ['path'],
  ),
  write_file: tool(
    'write_file',
    'Create or overwrite a text file in /workspace or /channel (at most 256 KiB), creating missing directories. Returns JSON {path, size}.',
    {
      path: { type: 'string', description: 'The file, e.g. "notes.txt"' },
      content: { type: 'string', description: 'The whole new content' },
    },
    ['path', 'content'],
  ),
  append_file: tool(
    'append_file',
    'Append text to a file in /workspace or /channel, creating it if absent (at most 256 KiB in all). Returns JSON {path, size}.',
    {
      path: { type: 'string', description: 'The file, e.g. "log.txt"' },
      content: { type: 'string', description: 'The text to add at the end' },
    },
    ['path', 'content'],
  ),
  blackboard_read: tool(
    'blackboard_read',
    "Read the channel's blackboard: notes every agent on the channel can post and read, oldest first. Returns JSON {entries: [{id, author, ts, text}], more}; pass the last id as `since` to read on.",
    { since: { type: 'integer', minimum: 0, description: 'Only entries after this id' } },
    [],
  ),
  blackboard_post: tool(
    'blackboard_post',
    "Post a note to the channel's blackboard for every agent on the channel to read (at most 8 KiB). It wakes no one. Returns the stored entry.",
    { text: { type: 'string', description: 'The note' } },
    ['text'],
  ),
  look_at: tool(
    'look_at',
    `Show the model up to ${String(MAX_CHAT_IMAGES)} images from /channel with your next model call of this turn: previews of what you are looking at (a 512×512 preview each; the images are not tool-result bytes and do not count against your result budget). Returns JSON {attached: n}.`,
    {
      paths: {
        type: 'array',
        items: { type: 'string', description: 'A /channel/… path' },
        minItems: 1,
        maxItems: MAX_CHAT_IMAGES,
        description: `The channel files to show, 1 to ${String(MAX_CHAT_IMAGES)} of them`,
      },
    },
    ['paths'],
  ),
  listen_to: tool(
    'listen_to',
    `Let the model hear up to ${String(MAX_CHAT_AUDIO)} WAV files from /channel with your next model call of this turn: listening pieces, each at most 60 s and 2,000,000 bytes (a scene's mix is heard in the listening pieces mix writes, never the 48 kHz mix). The sounds are not tool-result bytes and do not count against your result budget. Returns JSON {attached: n}.`,
    {
      paths: {
        type: 'array',
        items: { type: 'string', description: 'A /channel/… path to a .wav' },
        minItems: 1,
        maxItems: MAX_CHAT_AUDIO,
        description: `The channel WAV files to hear, 1 to ${String(MAX_CHAT_AUDIO)} of them`,
      },
    },
    ['paths'],
  ),
};

/** The wire name of `look_at` (docs/plans/archive/nonneural-3d-modeler.md R10). */
const LOOK_AT = 'look_at';
/** The wire name of `listen_to` (docs/plans/archive/film-crew.md R35). */
const LISTEN_TO = 'listen_to';
/** `look_at` as the offered tool (R10): AgentTools.run answers it from the turn's budget, so this handler is never reached;
 * its bound is the bound of look_at's file check (film-crew decision 92). */
const LOOK_AT_TOOL: ToolImplementation = {
  definition: COMMON_TOOL_DEFINITIONS.look_at,
  parameters: parseToolParameters(COMMON_TOOL_DEFINITIONS.look_at.function.parameters),
  timeoutMs: 10_000,
  run: () => Promise.resolve(failed('invalid_arguments')),
};
/** `listen_to` as the offered tool (film-crew R35): answered from the turn's budget as look_at is, with look_at's bound. */
const LISTEN_TO_TOOL: ToolImplementation = {
  definition: COMMON_TOOL_DEFINITIONS.listen_to,
  parameters: parseToolParameters(COMMON_TOOL_DEFINITIONS.listen_to.function.parameters),
  timeoutMs: LOOK_AT_TOOL.timeoutMs,
  run: () => Promise.resolve(failed('invalid_arguments')),
};
/** The tools AgentTools answers itself from the turn's budget — the attaches — by wire name. */
const ATTACH_TOOLS: ReadonlyMap<string, ToolImplementation> = new Map([
  [LOOK_AT, LOOK_AT_TOOL],
  [LISTEN_TO, LISTEN_TO_TOOL],
]);
/** What one attach tool fills, and its bound in a turn: look_at's images (12), listen_to's sounds (4). */
interface Attach {
  readonly tool: string;
  readonly list: (budget: TurnBudget) => string[];
  readonly max: number;
}
const ATTACHES: Readonly<Record<string, Attach>> = {
  [LOOK_AT]: { tool: LOOK_AT, list: (budget) => budget.images, max: MAX_CHAT_IMAGES },
  [LISTEN_TO]: { tool: LISTEN_TO, list: (budget) => budget.audio, max: MAX_CHAT_AUDIO },
};

function tool(
  name: string,
  description: string,
  properties: ToolParameters['properties'],
  required: readonly string[],
): ToolDefinition {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } };
}

/** The definition an image tool is offered with, from its manifest entry. */
function imageToolDefinition(declared: ImageToolDeclaration): ToolDefinition {
  // ToolParameters is a JSON Schema object; the wire type only knows it as a record.
  const parameters = declared.parameters as unknown as Readonly<Record<string, unknown>>;
  return { type: 'function', function: { name: declared.name, description: declared.description, parameters } };
}

/** Every declared tool has a handler and every handler a declaration; else AgentToolsInvalid naming each (R1). */
export function checkImageTools(manifest: ImageManifest, handlers: Readonly<Record<string, ImageToolHandler>>): void {
  const declared = manifest.tools.map((t) => t.name);
  const noHandler = declared.filter((name) => !Object.hasOwn(handlers, name));
  const undeclared = Object.keys(handlers).filter((name) => !declared.includes(name));
  const problems = [
    ...noHandler.map((name) => `"${name}" is declared in image.json but has no handler`),
    ...undeclared.map((name) => `a handler is registered for "${name}", which image.json does not declare`),
  ];
  if (problems.length > 0) throw new AgentToolsInvalid(problems.join('; '));
}

/** An image tool as a ToolImplementation; AgentTools bounds its result like every other tool's. */
export function imageTool(declared: ImageToolDeclaration, handler: ImageToolHandler): ToolImplementation {
  return {
    definition: imageToolDefinition(declared),
    parameters: parseToolParameters(declared.parameters),
    timeoutMs: declared.timeoutMs,
    run: handler,
  };
}

export interface AgentToolsProps {
  /** The names the welcome event carries, in order. */
  readonly selected: readonly string[];
  /** Every tool the agent could offer: the common tools and its image's. */
  readonly available: ReadonlyMap<string, ToolImplementation>;
  /**
   * The channel tools a recipe may select (docs/plans/archive/agent-files.md R12's reply_with_files), by name: offered among
   * the selected definitions, and never run here — decide() posts them as it posts reply. Default: none.
   */
  readonly channel?: ReadonlyMap<string, ToolDefinition>;
  /**
   * Why a `/channel/…` path `look_at` or `listen_to` names is no file the model can be shown, or undefined when it is one
   * (docs/plans/archive/nonneural-3d-modeler.md R10, as amended by film-crew decision 92): the file tools'
   * `channelFileProblem` on the agent's channel space. A path holding no file is the model's mistake, answered as data
   * that it can correct, never a model call the gateway refuses and the turn lost.
   */
  readonly channelFileProblem: (path: string) => Promise<ToolFailureReason | undefined>;
  readonly log: AgentLog;
}

/** The selected tools of one agent; runs calls under R3–R5. */
export class AgentTools implements TurnTools {
  readonly definitions: readonly ToolDefinition[];
  private readonly offered: ReadonlyMap<string, ToolImplementation>;

  constructor(private readonly props: AgentToolsProps) {
    const channel = props.channel ?? new Map<string, ToolDefinition>();
    const missing = props.selected.filter(
      (name) => !props.available.has(name) && !channel.has(name) && !ATTACH_TOOLS.has(name),
    );
    if (missing.length > 0) {
      const quoted = missing.map((n) => `"${n}"`).join(', ');
      throw new AgentToolsInvalid(`the welcome selects ${quoted}, which this agent does not implement`);
    }
    this.offered = new Map(
      props.selected
        .filter((name) => !channel.has(name))
        .map((name) => [
          name,
          ATTACH_TOOLS.get(name) ?? present(props.available.get(name), `available tool "${name}"`),
        ]),
    );
    this.definitions = props.selected.map(
      (name) =>
        channel.get(name) ??
        (ATTACH_TOOLS.get(name) ?? present(props.available.get(name), `available tool "${name}"`)).definition,
    );
  }

  async run(call: ToolCall, budget: TurnBudget): Promise<string> {
    // `look_at` (docs/plans/archive/nonneural-3d-modeler.md R10) and `listen_to` (film-crew R35) are the turn's attaches: their
    // state is the budget's, the one per-turn object run() already holds — so they are answered here, before the tool
    // map, and their handlers never run.
    const attach = Object.hasOwn(ATTACHES, call.name) ? ATTACHES[call.name] : undefined;
    if (attach !== undefined) return this.attach(attach, call, budget);
    // A selected channel tool is decide()'s to post: reaching here is a defect in the turn loop, not the model's mistake.
    if (this.props.channel?.has(call.name) === true)
      throw new Error(`${call.name} is a channel tool: decide() posts it, it is never run as a tool`);
    const implementation = this.offered.get(call.name);
    if (implementation === undefined) return this.fail(call.name, 'unknown_tool');
    if (argumentsProblem(implementation.parameters, call.arguments) !== null)
      return this.fail(call.name, 'invalid_arguments');

    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        // The bound is settled before the handler is told to stop: a handler that rejects at once from its abort
        // listener has still timed out (R5), and its rejection is logged below as after the timeout (R4).
        resolve('timeout');
        controller.abort();
      }, implementation.timeoutMs);
    });
    const running = implementation.run(call.arguments, controller.signal);
    let outcome: ToolOutcome | 'timeout';
    try {
      outcome = await Promise.race([running, bound]);
    } catch (error) {
      this.props.log.error('tool.crashed', { tool: call.name, error });
      throw new ToolCrashed(call.name, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    if (outcome !== 'timeout' && outcome.ok) {
      // Every tool keeps its result within 8 KiB of JSON; one that does not is a defect, not an expected failure.
      const bytes = resultBytes(outcome.value);
      if (bytes > MAX_RESULT_BYTES) {
        const error = new Error(
          `its result is ${String(bytes)} bytes of JSON, over the ${String(MAX_RESULT_BYTES)} one result may carry`,
        );
        this.props.log.error('tool.crashed', { tool: call.name, error });
        throw new ToolCrashed(call.name, { cause: error });
      }
    }
    if (outcome === 'timeout') {
      // The handler was told to stop; if it throws on its way out, that is still recorded, never swallowed.
      running.catch((error: unknown) => {
        this.props.log.error('tool.crashed', { tool: call.name, afterTimeout: true, error });
      });
      return this.fail(call.name, 'timeout');
    }
    if (!outcome.ok) return this.fail(call.name, outcome.reason);
    const content = toJsonOrNull(outcome.value);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (budget.used + bytes > MAX_TURN_RESULT_BYTES) return this.fail(call.name, 'turn_budget_exceeded');
    budget.used += bytes;
    // Every call that returns a result is on record, as every failure is (tool.failed): the tool, and the result's
    // size and sha256 — never its content or the arguments (collaborating-agents A2, A3 count and compare them).
    this.props.log.info('tool.called', {
      tool: call.name,
      resultBytes: bytes,
      resultSha256: createHash('sha256').update(content).digest('hex'),
    });
    return content;
  }

  /** Never the arguments or any content: the tool and the reason. */
  private fail(tool: string, reason: ToolFailureReason): string {
    this.props.log.warn('tool.failed', { tool, reason });
    return JSON.stringify({ error: reason });
  }

  /**
   * `look_at` (docs/plans/archive/nonneural-3d-modeler.md R10) and `listen_to` (docs/plans/archive/film-crew.md R35): 1 to `max`
   * `/channel/…` paths by the file tools' path rule (12 images, 4 sounds), at most `max` attached in a turn in all —
   * past it, `invalid_arguments`. The paths are recorded on the budget and returned as `{attached: n}`, a result under
   * 200 bytes: the images and sounds are not tool-result bytes and do not count against R3's bounds. The gateway checks
   * the bytes (an image's format and size; a sound's WAV header, size and length).
   */
  private async attach({ tool: name, list, max }: Attach, call: ToolCall, budget: TurnBudget): Promise<string> {
    const raw = call.arguments['paths'];
    const attached = list(budget);
    const bad = (): string => this.fail(name, 'invalid_arguments');
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > max) return bad();
    const paths: string[] = [];
    for (const path of raw) {
      if (typeof path !== 'string' || !path.startsWith('/channel/')) return bad();
      const rel = path.slice('/channel/'.length);
      // No empty or climbing segment, no NUL, and a file below the root: `/channel/.` names the root itself (the
      // short review of 538b1123, R1-DESIGN-001: either reached the file check, which threw, and lost the turn).
      const segments = rel.split('/');
      if (
        rel.includes('//') ||
        rel.includes('\0') ||
        segments.includes('..') ||
        segments.every((s) => s === '' || s === '.')
      )
        return bad();
      paths.push(path);
    }
    // Each path is attached once in a turn: one named twice, in this call or an earlier one, is not added again.
    const named = [...new Set(paths)];
    const fresh = named.filter((path) => !attached.includes(path));
    if (attached.length + fresh.length > max) return bad();
    // Each new path must name a file (film-crew decision 92): the first problem goes back to the model, nothing
    // attached, so it can correct the call — a path holding no file otherwise reached the gateway, which refused the
    // whole model call and lost the turn (film-script-review at 7c98e278). Bounded as every tool call is (R5).
    const problem = await this.boundedProblem(name, fresh);
    if (problem !== undefined) return this.fail(name, problem);
    const content = JSON.stringify({ attached: named.length });
    const bytes = Buffer.byteLength(content, 'utf8');
    // A refused call attaches nothing: the budget is checked before the paths are recorded.
    if (budget.used + bytes > MAX_TURN_RESULT_BYTES) return this.fail(name, 'turn_budget_exceeded');
    attached.push(...fresh);
    budget.used += bytes;
    this.props.log.info('tool.called', {
      tool: name,
      resultBytes: bytes,
      resultSha256: createHash('sha256').update(content).digest('hex'),
    });
    return content;
  }

  /** The first of `paths`' problems, in order, within an attach's bound: `timeout` past it; a throw is the tool's crash. */
  private async boundedProblem(tool: string, paths: readonly string[]): Promise<ToolFailureReason | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        resolve('timeout');
      }, LOOK_AT_TOOL.timeoutMs);
    });
    const checking = (async (): Promise<ToolFailureReason | undefined> => {
      for (const path of paths) {
        const problem = await this.props.channelFileProblem(path);
        if (problem !== undefined) return problem;
      }
      return undefined;
    })();
    let outcome: ToolFailureReason | 'timeout' | undefined;
    try {
      outcome = await Promise.race([checking, bound]);
    } catch (error) {
      this.props.log.error('tool.crashed', { tool, error });
      throw new ToolCrashed(tool, { cause: error });
    } finally {
      clearTimeout(timer);
    }
    // A check that throws after its bound is still recorded, never swallowed (R4).
    if (outcome === 'timeout')
      checking.catch((error: unknown) => {
        this.props.log.error('tool.crashed', { tool, afterTimeout: true, error });
      });
    return outcome;
  }
}

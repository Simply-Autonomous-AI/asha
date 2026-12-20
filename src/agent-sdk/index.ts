// The agent SDK: what code inside an agent container uses to reach the
// harness. Agents depend on the ModelClient and ChannelClient contracts; the
// harness implementation is HarnessClient. serveAgent is the agent's main
// loop: it joins the channel under the name the agent chose, learns the
// handle the channel gave it, then handles and acks every delivery — the ack
// is what tells the channel the agent has finished working on it. Each
// delivery is a span, and so is each chat, embed and conversation post it
// makes (telemetry.ts); the spans are flushed before the ack.

import { access, constants, readFile, stat } from 'node:fs/promises';

import {
  AgentEnv,
  BLACKBOARD_REFUSALS,
  NOTES_REFUSALS,
  CALL_REFUSAL_REASONS,
  DEFAULT_MAX_TOKENS,
  AGENT_CHAT_TIMEOUT_MS,
  RECIPE_CHAT_TIMEOUT_MIN_MS,
  RECIPE_MAX_TOKENS_LIMIT,
  Routes,
  TRACEPARENT_HEADER,
  traceReasonOf,
  type AgentInfo,
  type AckRequest,
  type AgentStreamEvent,
  type BlackboardEntry,
  type BlackboardPostResponse,
  type BlackboardReadResponse,
  type BlackboardRefusal,
  type NotesReadRequest,
  type NotesReadResponse,
  type NotesRefusal,
  type NotesWriteRequest,
  type NotesWriteResponse,
  type WelcomeNotes,
  type CallAnswerRequest,
  type CallAnswerResponse,
  type CallRefusalReason,
  type ChannelMessage,
  type ConsultRequest,
  type ConsultResponse,
  type ChatRequest,
  type ChatResponse,
  type Delivery,
  type EmbedRequest,
  type EmbedResponse,
  type GuidanceDocument,
  type PostRequest,
  type ResumedFrom,
  type RosterResponse,
  type TraceReason,
  type AgentAsset,
  type ModuleCallRequest,
  type ModuleCallResponse,
  type ModuleToolOffer,
  LAUNCH_AGENT_TIMEOUT_MS,
  LAUNCH_REFUSAL_REASONS,
  type AgentLaunchRequest,
  type AgentLaunchResponse,
  type LaunchGrant,
  answerSchemaProblem,
  type AnswerSchema,
  type ResumeRequest,
  type SpaceBounds,
  type FolderTask,
  type WelcomeSpace,
  type ApiAnswerRequest,
  type ApiEventsRequest,
  STATE_SAVE_MAX_MS,
  THREAD_ERASE_MAX_MS,
} from '../shared/protocol.js';
import {
  DEFAULT_SPACE_BOUNDS,
  RETURN_ANSWER_MS,
  RETURN_MARGIN_MS,
  spaceBoundsProblem,
  spaceUsageMs,
  type SizeRequest,
  type SizeResponse,
  type SpaceResponse,
} from '../shared/allowance.js';
import { boundedSignal, withTimeout } from '../shared/abort.js';
import { present } from '../shared/assert-present.js';
import {
  TOOL_FAILURE_REASONS,
  parseImageManifest,
  parseToolParameters,
  type ImageManifest,
  type ToolFailureReason,
} from '../shared/tools.js';
import type { BlackboardAnswer, BlackboardClient } from './blackboard-tools.js';
import type { ApiHost, ApiInbound, ApiPosted, ApiSession, ApiWire, ServedApi } from './api.js';
import { blackboardTools } from './blackboard-tools.js';
import { channelFileProblem, fileTools } from './file-tools.js';
import { datasetsClient, type AgentDatasets } from './datasets.js';
import { jobsClient, NO_JOBS, type AgentJobs } from './jobs.js';
import type { AgentLog } from './log.js';
import type { AgentTelemetry, CallOutcome } from './telemetry.js';
import {
  ASK_USER,
  ASK_USER_TOOL,
  LAUNCH_AGENT,
  REPLY_WITH_FILES,
  REPLY_WITH_FILES_TOOL,
  launchAgentTool,
  type FilesReplyResult,
  type LaunchResult,
} from './channel.js';
import { AgentTools, checkImageTools, imageTool, type ImageToolHandler, type ToolImplementation } from './tools.js';

export * from './api.js';
export * from './blackboard-tools.js';
export * from './channel.js';
export * from './file-tools.js';
export * from './http-fetch.js';
export * from './datasets.js';
export * from './jobs.js';
export * from './log.js';
export type { StreamedChat } from './stream-chat.js';
export { isSharedUser } from '../shared/shared-user.js';
export * from './telemetry.js';
export * from './tools.js';
import { ONLINE_STATUS } from './channel.js';
import { streamChat as streamModelChat, unreached, type ChatFailure, type StreamedChat } from './stream-chat.js';

export interface ModelClient {
  chat(request: ChatRequest): Promise<ChatResponse>;
  /**
   * `chat`, its text as it is written (chat step 11, R13): `onText` is told each piece in order, `signal` stops the call —
   * the request is closed and the text so far is the answer, `stopped: true` — and a stream cut before its end is a failure.
   * Required of a client whose agent calls `context.streamChat`.
   */
  streamChat?(request: ChatRequest, onText: (text: string) => void, signal: AbortSignal): Promise<StreamedChat>;
}

/** Texts to vectors through the harness, with the recipe's embedding model. */
export interface EmbeddingClient {
  embed(texts: readonly string[], purpose: 'query' | 'document'): Promise<EmbedResponse>;
}

/** An open channel stream: who the channel says this agent is, and its deliveries. */
export interface ChannelSession {
  /** The agent's handle on the channel, e.g. `hewo-1`. */
  readonly handle: string;
  readonly channel: string;
  /** The daemon's run id, from the welcome event (docs/plans/archive/film-crew.md R4a): 8 hex, new at each daemon start. */
  readonly run: string;
  /** The tools its recipe selects, from the welcome event (docs/plans/archive/agent-tools.md R1). */
  readonly tools: readonly string[];
  /** Its recipe's system prompt, its role text, from the welcome event (docs/plans/archive/collaborating-agents.md R1). */
  readonly prompt: string;
  /** Its recipe's full-text documents, from the welcome event, for its system prompt on every turn (R2). */
  readonly guidance: readonly GuidanceDocument[];
  /**
   * What its recipe persists, for a persisted agent (docs/plans/archive/agent-persistence.md R10): such an agent acks a
   * delivery only once the background work it started has settled, so the checkpoint after the ack holds it.
   */
  readonly persist?: readonly AgentAsset[];
  /** When it resumed saved state, and its handle then (R8). */
  readonly resumed?: ResumedFrom;
  /** Its granted module tools (docs/plans/archive/extension-modules.md R10): [] for none, and from a welcome without them. */
  readonly modules: readonly ModuleToolOffer[];
  /** Its launch grant (docs/plans/archive/patterns-phase-3.md R29), when its recipe has one: it offers `launch_agent`. */
  readonly launch?: LaunchGrant;
  /** Its recipe names `nestedCalls: true` (R33): its call turns offer consult. */
  readonly nestedCalls?: true;
  /** Its recipe's `answerSchema` (docs/plans/archive/image-generation.md R34): its reply takes these fields. */
  readonly answerSchema?: AnswerSchema;
  /** Its recipe names `singleConsult: true` (docs/plans/archive/nonneural-3d-modeler.md R15a): its consult takes one member per call. */
  readonly singleConsult?: true;
  /** Its recipe names `noPass: true` (docs/plans/archive/agent-calls.md R4 as amended 2026-10-31): its call turns offer no pass. */
  readonly noPass?: true;
  /** Its recipe's `maxTokens` (docs/plans/archive/nonneural-3d-modeler.md R26(e)), when it names one. */
  readonly maxTokens?: number;
  /**
   * Its recipe's `chatTimeoutMs` (docs/plans/archive/coding-agent.md R4), when it names one: the client bounds each of its model
   * calls by it in place of its own `chatTimeoutMs`.
   */
  readonly chatTimeoutMs?: number;
  /** Its chat model's `serve.contextSize` (coding-agent R4), for an agent whose chat model is a catalogue entry. */
  readonly contextSize?: number;
  /**
   * Its chat model's two silence bounds (coding-agent R4), to the first chunk and between chunks, for an agent whose
   * image declares `loopTools`: its own loop's timeouts are sized from them (R8).
   */
  readonly firstChunkBoundMs?: number;
  readonly idleBoundMs?: number;
  /** Its recipe's `folderTask` (docs/plans/archive/coding-agent.md R14), when it names one: its task loop's bounds. */
  readonly folderTask?: FolderTask;
  /** Its recipe's `memberTask` (docs/plans/archive/coding-team.md R34), when it names one: a member session's bounds. */
  readonly memberTask?: FolderTask;
  /**
   * Its channel file space's bounds as its stream last gave them (docs/plans/archive/film-crew.md R32): the welcome's — the
   * defaults from a welcome without them — then each `bounds` event's, the latest replacing what it held.
   */
  readonly bounds: () => SpaceBounds;
  /** Its team's spaces mounted in its container (docs/plans/archive/model-training-team.md R29): absent from a welcome naming none. */
  readonly spaces?: readonly WelcomeSpace[];
  /** Its team's note kinds (docs/plans/archive/team-notes.md R12): absent but for a member launched with a team declaring them. */
  readonly notes?: WelcomeNotes;
  /** The agent's deliveries, in order, until the harness closes the stream. */
  readonly deliveries: AsyncIterable<Delivery>;
}

/**
 * The bound on an output with files while its channel space's return bound is the default (docs/plans/archive/agent-files.md
 * R12): the daemon answers it within 20 s — 10 for the space's lock, then the copies — so the agent's usual 10 s
 * request bound would cut it short. Every image passes it as `filesRequestTimeoutMs`; once an allowance raises the
 * daemon's `returnMs` (docs/plans/archive/film-crew.md R32), the post is bounded at `returnMs` + RETURN_MARGIN_MS instead.
 */
export const REPLY_WITH_FILES_TIMEOUT_MS = RETURN_ANSWER_MS + RETURN_MARGIN_MS;

/** A module call's outcome as a tool's (extension-modules R8): its result, or a reason from the closed set. */
export type ToolOutcomeLike =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: ToolFailureReason };

/** The SDK's margin over a module tool's bound (R10): the harness answers at timeoutMs, so its answer comes first. */
export const MODULE_CALL_MARGIN_MS = 5_000;

/** Granted module tools as the agent runs them (R10): offered after the selected tools, each run through the module-call route. */
export function moduleTools(
  offers: readonly ModuleToolOffer[],
  client: { moduleCall(request: ModuleCallRequest, signal: AbortSignal): Promise<ToolOutcomeLike> },
): Map<string, ToolImplementation> {
  return new Map(
    offers.map((offer): [string, ToolImplementation] => [
      offer.name,
      {
        definition: {
          type: 'function',
          function: { name: offer.name, description: offer.description, parameters: offer.parameters },
        },
        parameters: parseToolParameters(offer.parameters),
        timeoutMs: offer.timeoutMs + MODULE_CALL_MARGIN_MS,
        run: (args, signal) => client.moduleCall({ tool: offer.name, arguments: args }, signal),
      },
    ]),
  );
}

/** A call route's answer: its value, or the channel's refusal as data (docs/plans/archive/agent-calls.md R2, R5). */
export type CallResult<T, R extends CallRefusalReason = CallRefusalReason> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: R };

export interface ChannelClient {
  /**
   * Joins the channel under `name`; the channel makes it unique (`name-1`, `name-2`, …). `onApi`, when given, is told
   * each `api_call` and `api_cancel` of the stream, in order and from the moment the welcome is read, whatever the
   * handler is doing (docs/plans/chat.md, design 5.6); without it they are ignored, as a heartbeat is.
   */
  open(name: string, onApi?: (event: ApiInbound) => void): Promise<ChannelSession>;
  post(request: PostRequest): Promise<ChannelMessage>;
  /**
   * An output with files from /channel (docs/plans/archive/agent-files.md R12), bounded by REPLY_WITH_FILES_TIMEOUT_MS and
   * whatever a raise has added to the daemon's `returnMs` (film-crew R32): the daemon copies each out and checks it.
   * Its 409 `file_refused` or `returned_full` (R32a) is data; any other refusal throws.
   */
  postFiles(request: {
    readonly conversation: string;
    readonly text: string;
    readonly files: readonly string[];
  }): Promise<
    CallResult<ChannelMessage, never> | { readonly ok: false; readonly reason: 'file_refused' | 'returned_full' }
  >;
  /** Opens a call while handling `request.delivery`; any 409 refusal is data (R2). */
  consult(request: ConsultRequest): Promise<CallResult<ConsultResponse>>;
  /** Answers or passes the call question held as `request.delivery`; call_closed is data, any other refusal throws (R5). */
  answerCall(request: CallAnswerRequest): Promise<CallResult<CallAnswerResponse, 'call_closed'>>;
  ack(deliveryId: string): Promise<void>;
  /**
   * Asks the daemon to save this agent's persisted folders now (chat step 11, R51): `POST /agent/v1/state/save`. Resolves
   * once a checkpoint that began after the call is promoted; a failure throws StateSaveError. Required of a client whose
   * agent calls `context.saveState`.
   */
  saveState?(): Promise<void>;
  /**
   * Erases one user's one thread from everywhere the daemon keeps it (chat step 11, R14, R55, R61): `POST
   * /agent/v1/channel/erase-thread`. Refused (403, HarnessRequestError) for a user whose call or delivery the agent does not
   * hold. Required of a client whose agent calls `context.eraseThread`.
   */
  eraseThread?(user: string, thread: string): Promise<void>;
  /** The other online agents on this agent's channel, with what each does. */
  roster(): Promise<AgentInfo[]>;
  /**
   * Sizes the production's allowance (docs/plans/archive/film-crew.md R32): `POST /agent/v1/channel/allowance`. The figures as
   * the call left them; a refusal — an unknown unit, a count that is not a non-negative whole number, a team with no
   * allowance — throws HarnessRequestError, a defect in the script that called it.
   */
  size(request: SizeRequest): Promise<SizeResponse>;
  /** The channel space as its listing finds it, and colima's disk (R32, R32b): `GET /agent/v1/channel/space`. */
  space(): Promise<SpaceResponse>;
  /**
   * Says whether a relaunch resumes this agent (docs/plans/archive/film-crew.md R29a): `POST /agent/v1/channel/resume`. For the
   * entry member of a team whose `team.json` declares `resume`; a refusal throws HarnessRequestError.
   */
  resume(request: ResumeRequest): Promise<void>;
  /**
   * Launches a recipe the agent's grant names, for the delivery it holds (docs/plans/archive/patterns-phase-3.md R30), bounded
   * by LAUNCH_AGENT_TIMEOUT_MS: the handle, or `{error}` for a refusal, the daemon stopping or the bound. Required of a
   * client whose agent has a launch grant.
   */
  launchAgent?(request: AgentLaunchRequest): Promise<LaunchResult>;
}

export interface AgentEnvironment {
  readonly harnessUrl: string;
  readonly agentToken: string;
}

/** A required agent environment variable is absent. The agent cannot run. */
export class MissingAgentEnvironment extends Error {
  constructor(readonly variable: string) {
    super(`${variable} is required; an agent never guesses how to reach the harness`);
    this.name = 'MissingAgentEnvironment';
  }
}

/** The harness rejected a request — a contract violation, not a model failure. */
export class HarnessRequestError extends Error {
  constructor(
    readonly route: string,
    readonly status: number,
    readonly body: string,
    options?: ErrorOptions,
  ) {
    super(`harness rejected ${route}: HTTP ${String(status)}: ${body}`, options);
    this.name = 'HarnessRequestError';
  }
}

/**
 * The channel refused a post, a consult or an answer for a reason the turn cannot change (docs/plans/archive/patterns-phase-3.md
 * R19, R24): the harness ended the conversation (`conversation_ended`), or one of its asks already waits for the user
 * (`ask_open`). Nothing was posted. serveAgent ends the turn here, logs `post.refused` once, and acks the delivery: the
 * agent goes on, never failing for it.
 */
export class PostRefused extends HarnessRequestError {
  constructor(
    route: string,
    readonly reason: PostRefusalReason,
    body: string,
  ) {
    super(route, 409, body);
    this.name = 'PostRefused';
  }
}

/** The refusals PostRefused carries (R19, R24). */
export const POST_REFUSALS = ['conversation_ended', 'ask_open'] as const;
export type PostRefusalReason = (typeof POST_REFUSALS)[number];

/** A 409's reason, when it is one PostRefused carries; else undefined. A body that is no JSON is the caller's to say. */
function postRefusal(text: string): PostRefusalReason | undefined {
  let reason: unknown;
  try {
    reason = (JSON.parse(text) as { reason?: unknown }).reason;
  } catch {
    return undefined;
  }
  return typeof reason === 'string' && (POST_REFUSALS as readonly string[]).includes(reason)
    ? (reason as PostRefusalReason)
    : undefined;
}

/**
 * The daemon could not save the agent's persisted folders when asked (docs/plans/chat.md, step 11; R51): `reason` is the
 * failure's word (`over_bound`, `copy_failed`, `write_failed`, `invalid_entry`, `timeout`, `journal_failed`) or, for an
 * agent being stopped or gone, `stopping` or `left`; `retryable` says whether asking again can work. The change the
 * agent made is not known to be on disk.
 */
export class StateSaveError extends HarnessRequestError {
  constructor(
    route: string,
    status: number,
    body: string,
    readonly reason: string,
    readonly retryable: boolean,
  ) {
    super(route, status, body);
    this.name = 'StateSaveError';
  }
}

/** A save route's 503 body, when it is the daemon's own; else undefined, and the caller says it as a plain refusal. */
function stateSaveFailure(text: string): { readonly reason: string; readonly retryable: boolean } | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof body !== 'object' || body === null) return undefined;
  const { reason, retryable } = body as { reason?: unknown; retryable?: unknown };
  return typeof reason === 'string' && typeof retryable === 'boolean' ? { reason, retryable } : undefined;
}

/** The channel stream went silent for longer than its bound. */
export class ChannelStreamStalled extends Error {
  constructor(readonly idleMs: number) {
    super(`no word from the harness on the channel stream for ${String(idleMs)} ms`);
    this.name = 'ChannelStreamStalled';
  }
}

export function readAgentEnvironment(env: NodeJS.ProcessEnv): AgentEnvironment {
  const harnessUrl = env[AgentEnv.harnessUrl];
  if (!harnessUrl) throw new MissingAgentEnvironment(AgentEnv.harnessUrl);
  const agentToken = env[AgentEnv.agentToken];
  if (!agentToken) throw new MissingAgentEnvironment(AgentEnv.agentToken);
  return { harnessUrl, agentToken };
}

export interface HarnessClientProps {
  readonly environment: AgentEnvironment;
  /**
   * Bound on one model call, end to end through the harness, until a welcome names its recipe's own `chatTimeoutMs`
   * (docs/plans/archive/coding-agent.md R4), which then bounds every chat call; an embedding call keeps this bound.
   */
  readonly chatTimeoutMs: number;
  /** Bound on a post or an ack. */
  readonly requestTimeoutMs: number;
  /**
   * Bound on an output with files while the channel space's return bound is its default 20 s
   * (REPLY_WITH_FILES_TIMEOUT_MS in an image: the daemon's answer and RETURN_MARGIN_MS; agent-files R12). A raise of
   * the daemon's `returnMs` (docs/plans/archive/film-crew.md R32) adds what it adds, so in an image the bound is always
   * `returnMs` + RETURN_MARGIN_MS.
   */
  readonly filesRequestTimeoutMs: number;
  /** Bound on silence on the channel stream; the harness heartbeats well inside it. */
  readonly streamIdleTimeoutMs: number;
  /**
   * Injected for tests; `createHarnessFetch(harnessHttpAgent(), log)` in production (http-fetch.ts), never the global fetch: Node's fetch cuts a
   * response at 300 s, which ended a module call bounded past it (text-to-image's D2).
   */
  readonly fetch: typeof fetch;
  /** Every chat, embed and conversation post is a span of the delivery being handled. */
  readonly telemetry: AgentTelemetry;
}

/** A model call's span: ok, or the call's failure reason. */
function modelOutcome(response: ChatResponse | EmbedResponse): CallOutcome {
  return response.ok ? { status: 'ok' } : { status: 'error', reason: traceReasonOf(response.reason) };
}

/** A call route's span: ok, or refused when the channel refused it. */
function refusedOutcome(result: CallResult<unknown>): CallOutcome {
  return result.ok ? { status: 'ok' } : { status: 'error', reason: 'refused' };
}

/** A harness call that threw: the harness refused it, it timed out, it could not reach the harness, or the answer was unusable. */
function harnessFailure(error: unknown): TraceReason {
  if (error instanceof HarnessRequestError) return 'refused';
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof TypeError && error.message === 'fetch failed') return 'unavailable';
  return 'bad_response';
}

// The welcome is the harness's own JSON, typed as AgentStreamEvent — but every field below is still checked as
// data, since a malformed welcome must fail loudly here rather than mis-offer a tool the agent cannot run
// (PRINCIPLES §11). Each check reads its field through `unknown`, never the welcome's declared type: that type is
// only ever as true as the harness that sent the bytes, so trusting it here would make a genuinely malformed field
// invisible to the type checker, and the field's narrower declared type (e.g. `nestedCalls?: true`) would make the
// very check that catches a wrong value (e.g. `nestedCalls: false`) look like dead code.

/** A recipe flag the welcome carries (`nestedCalls`, `singleConsult`): `true` or absent, never anything else. */
function invalidTrueFlag(flag: unknown): boolean {
  return flag !== undefined && flag !== true;
}

function invalidLaunch(launch: unknown): boolean {
  if (launch === undefined) return false;
  if (typeof launch !== 'object' || launch === null) return true;
  const raw = launch as Record<string, unknown>;
  return (
    !Array.isArray(raw['recipes']) ||
    !(raw['recipes'] as unknown[]).every((r) => typeof r === 'string') ||
    typeof raw['maxPerConversation'] !== 'number'
  );
}

function invalidModule(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return true;
  const m = entry as Record<string, unknown>;
  return (
    typeof m['name'] !== 'string' ||
    typeof m['description'] !== 'string' ||
    typeof m['parameters'] !== 'object' ||
    m['parameters'] === null ||
    typeof m['timeoutMs'] !== 'number'
  );
}

function invalidModules(modules: unknown): boolean {
  return modules !== undefined && (!Array.isArray(modules) || modules.some(invalidModule));
}

function invalidPersist(persist: unknown): boolean {
  return (
    persist !== undefined && (!Array.isArray(persist) || !persist.every((a) => a === 'memory' || a === 'workspace'))
  );
}

function invalidTools(tools: unknown): boolean {
  return !Array.isArray(tools) || !tools.every((t) => typeof t === 'string');
}

function invalidPrompt(prompt: unknown): boolean {
  return typeof prompt !== 'string' || prompt === '';
}

function invalidGuidanceEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return true;
  const d = entry as Record<string, unknown>;
  return typeof d['path'] !== 'string' || typeof d['text'] !== 'string';
}

function invalidGuidance(guidance: unknown): boolean {
  return !Array.isArray(guidance) || guidance.some(invalidGuidanceEntry);
}

/** The daemon's run id as its welcome carries it (docs/plans/archive/film-crew.md R4a): 8 hex characters. */
const RUN_ID = /^[0-9a-f]{8}$/;

/** A `bounds` event's four figures, checked as data (film-crew R32): a malformed one fails the stream loudly. */
function requireBounds(event: Extract<AgentStreamEvent, { type: 'bounds' }>): SpaceBounds {
  const { bytes, entries, fileBytes, returnMs } = event;
  const bounds = { bytes, entries, fileBytes, returnMs };
  const problem = spaceBoundsProblem(bounds);
  if (problem !== undefined)
    throw new HarnessRequestError(Routes.agentChannel, 200, `a bounds event's ${problem}: ${JSON.stringify(event)}`);
  return bounds;
}

/**
 * The welcome's `bounds` checked as data (film-crew R32; helper of {@link requireWelcome}): absent from an older
 * daemon, never malformed.
 */
function requireWelcomeBounds(welcome: Welcome): void {
  const bounds: unknown = (welcome as { bounds?: unknown }).bounds;
  if (bounds === undefined) return;
  const problem = spaceBoundsProblem(bounds);
  if (problem !== undefined)
    throw new HarnessRequestError(Routes.agentChannel, 200, `the welcome's ${problem}: ${JSON.stringify(welcome)}`);
}

/** Where a container mounts its team's spaces, each at `<this>/<name>` (model-training-team R29). */
const SPACES_ROOT = '/spaces';

/** A space name as a team file may give it (model-training-team R29): a folder of /spaces, nothing else. */
const WELCOME_SPACE_NAME = /^[a-z][a-z0-9-]{0,15}$/;

/**
 * The welcome's `spaces` checked as data (model-training-team R29; helper of {@link requireWelcome}): absent, or a list
 * of spaces each named as a team file names one, with a positive integer of bytes and of entries.
 */
function requireWelcomeSpaces(welcome: Welcome): void {
  const spaces: unknown = (welcome as { spaces?: unknown }).spaces;
  if (spaces === undefined) return;
  const valid = (space: unknown): boolean => {
    if (typeof space !== 'object' || space === null) return false;
    const { name, bytes, entries } = space as Record<string, unknown>;
    const positive = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0;
    return typeof name === 'string' && WELCOME_SPACE_NAME.test(name) && positive(bytes) && positive(entries);
  };
  if (!Array.isArray(spaces) || !spaces.every(valid))
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's spaces are not a list of {name, bytes, entries}: ${JSON.stringify(welcome)}`,
    );
}

/**
 * The welcome's `notes` checked as data (docs/plans/archive/team-notes.md R12; helper of {@link requireWelcome}): absent, or
 * `{kinds}` each a kind string, a scope of TEAM_NOTE_SCOPES' and a boolean `write`.
 */
function requireWelcomeNotes(welcome: Welcome): void {
  const notes: unknown = (welcome as { notes?: unknown }).notes;
  if (notes === undefined) return;
  const valid = (k: unknown): boolean => {
    if (typeof k !== 'object' || k === null) return false;
    const { kind, scope, write } = k as Record<string, unknown>;
    return typeof kind === 'string' && (scope === 'server' || scope === 'user') && typeof write === 'boolean';
  };
  const kinds: unknown = typeof notes === 'object' && notes !== null ? (notes as { kinds?: unknown }).kinds : undefined;
  if (!Array.isArray(kinds) || !kinds.every(valid))
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's notes are not {kinds: [{kind, scope, write}]}: ${JSON.stringify(welcome)}`,
    );
}

/**
 * The welcome's team fields as the session carries them (helper of HarnessClient.open): its team's spaces
 * (model-training-team R29) and note kinds (docs/plans/archive/team-notes.md R12), each only when the welcome names it.
 */
function welcomeTeamFields(welcome: Pick<Welcome, 'spaces' | 'notes'>): Pick<ChannelSession, 'spaces' | 'notes'> {
  return {
    ...(welcome.spaces === undefined ? {} : { spaces: welcome.spaces }),
    ...(welcome.notes === undefined ? {} : { notes: welcome.notes }),
  };
}

/** The welcome event, narrowed from the stream's event union once its shape is checked. */
type Welcome = Extract<AgentStreamEvent, { type: 'welcome' }>;

/**
 * The welcome's `chatTimeoutMs`, `contextSize`, `firstChunkBoundMs` and `idleBoundMs` checked as data
 * (docs/plans/archive/coding-agent.md R4; helper of {@link requireWelcome}): each absent, or an integer — the first in
 * RECIPE_CHAT_TIMEOUT_MIN_MS..AGENT_CHAT_TIMEOUT_MS, the others positive.
 */
function requireWelcomeChatFields(welcome: Welcome): void {
  const { chatTimeoutMs } = welcome as { chatTimeoutMs?: unknown };
  if (
    chatTimeoutMs !== undefined &&
    !(
      typeof chatTimeoutMs === 'number' &&
      Number.isInteger(chatTimeoutMs) &&
      chatTimeoutMs >= RECIPE_CHAT_TIMEOUT_MIN_MS &&
      chatTimeoutMs <= AGENT_CHAT_TIMEOUT_MS
    )
  )
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's chatTimeoutMs is not an integer in ${String(RECIPE_CHAT_TIMEOUT_MIN_MS)}..${String(AGENT_CHAT_TIMEOUT_MS)}: ${JSON.stringify(welcome)}`,
    );
  const fields = welcome as { contextSize?: unknown; firstChunkBoundMs?: unknown; idleBoundMs?: unknown };
  for (const key of ['contextSize', 'firstChunkBoundMs', 'idleBoundMs'] as const) {
    const value = fields[key];
    if (value !== undefined && !(typeof value === 'number' && Number.isInteger(value) && value > 0))
      throw new HarnessRequestError(
        Routes.agentChannel,
        200,
        `the welcome's ${key} is not a positive integer: ${JSON.stringify(welcome)}`,
      );
  }
  requireWelcomeTask(welcome, 'folderTask');
  requireWelcomeTask(welcome, 'memberTask');
}

/**
 * The welcome's `maxTokens`, checked as data once its `contextSize` is: a laddered rung's output figure
 * (docs/plans/archive/model-ladder.md R28) may be above RECIPE_MAX_TOKENS_LIMIT, which no cap of asha's own may lower, so beside a
 * window the bound is the window less one; with none (a provider's model), the recipe's own limit.
 */
function requireWelcomeMaxTokens(welcome: Welcome, maxTokens: unknown): void {
  const { contextSize } = welcome as { contextSize?: number };
  const cap = contextSize === undefined ? RECIPE_MAX_TOKENS_LIMIT : contextSize - 1;
  if (
    maxTokens !== undefined &&
    (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens <= 0 || maxTokens > cap)
  )
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's maxTokens is not an integer in 1..${String(cap)}: ${JSON.stringify(welcome)}`,
    );
}

/** The four keys of a welcome's `folderTask` (docs/plans/archive/coding-agent.md R14) and `memberTask` (coding-team R34). */
const FOLDER_TASK_KEYS = ['callLimit', 'opencodeBoundMs', 'memoryGiB', 'cpus'];

/** The welcome's `folderTask` or `memberTask` checked as data (R14, R34): absent, or exactly its four keys, each a positive number. */
function requireWelcomeTask(welcome: Welcome, key: 'folderTask' | 'memberTask'): void {
  const task = (welcome as { folderTask?: unknown; memberTask?: unknown })[key];
  if (task === undefined) return;
  const ok =
    typeof task === 'object' &&
    task !== null &&
    !Array.isArray(task) &&
    Object.keys(task).length === FOLDER_TASK_KEYS.length &&
    FOLDER_TASK_KEYS.every((k) => {
      const v: unknown = (task as Record<string, unknown>)[k];
      return typeof v === 'number' && Number.isFinite(v) && v > 0;
    });
  if (!ok)
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's ${key} is not {callLimit, opencodeBoundMs, memoryGiB, cpus} of positive numbers: ${JSON.stringify(welcome)}`,
    );
}

/**
 * The stream's first event, checked as data (see the comment above `invalidTrueFlag`): it must be a welcome whose
 * every field is well-formed, else the session cannot be opened. Returns the welcome, narrowed.
 */
function requireWelcome(first: IteratorResult<AgentStreamEvent>): Welcome {
  if (first.done || first.value.type !== 'welcome') {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `expected a welcome first, got ${JSON.stringify(first.value ?? null)}`,
    );
  }
  const welcome = first.value;
  // The daemon's run id (docs/plans/archive/film-crew.md R4a): a script compares it with the one a record was written under,
  // so a welcome without it, or with anything else in its place, opens no session.
  if (typeof (welcome as { run?: unknown }).run !== 'string' || !RUN_ID.test(welcome.run))
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's run is not the daemon's run id (8 hex characters): ${JSON.stringify(welcome)}`,
    );
  requireWelcomeBounds(welcome);
  requireWelcomeSpaces(welcome);
  requireWelcomeNotes(welcome);
  const {
    nestedCalls,
    noPass,
    singleConsult,
    answerSchema,
    maxTokens,
    launch,
    modules,
    persist,
    tools,
    prompt,
    guidance,
  } = welcome;
  requireWelcomeChatFields(welcome);
  requireWelcomeMaxTokens(welcome, maxTokens);
  if (invalidTrueFlag(nestedCalls))
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's nestedCalls is not true: ${JSON.stringify(welcome)}`,
    );
  if (invalidTrueFlag(noPass))
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's noPass is not true: ${JSON.stringify(welcome)}`,
    );
  if (invalidTrueFlag(singleConsult))
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's singleConsult is not true: ${JSON.stringify(welcome)}`,
    );
  if (answerSchema !== undefined && answerSchemaProblem(answerSchema) !== undefined)
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's answerSchema ${String(answerSchemaProblem(answerSchema))}: ${JSON.stringify(welcome)}`,
    );
  if (invalidLaunch(launch)) {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's launch is not {recipes, maxPerConversation}: ${JSON.stringify(welcome)}`,
    );
  }
  if (invalidModules(modules)) {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's modules is not a list of {name, description, parameters, timeoutMs}: ${JSON.stringify(welcome)}`,
    );
  }
  if (invalidPersist(persist)) {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome's persist is not a list of "memory" and "workspace": ${JSON.stringify(welcome)}`,
    );
  }
  if (invalidTools(tools)) {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome carries no tools list: ${JSON.stringify(welcome)}`,
    );
  }
  // No image carries a role of its own (collaborating-agents R1): an agent without its recipe's prompt cannot start.
  if (invalidPrompt(prompt)) {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome carries no prompt: ${JSON.stringify(welcome)}`,
    );
  }
  if (invalidGuidance(guidance)) {
    throw new HarnessRequestError(
      Routes.agentChannel,
      200,
      `the welcome carries no guidance list: ${JSON.stringify(welcome)}`,
    );
  }
  return welcome;
}

export class HarnessClient implements ModelClient, EmbeddingClient, ChannelClient, BlackboardClient {
  /**
   * The channel space's bounds as the stream last gave them (docs/plans/archive/film-crew.md R32): the defaults until a
   * welcome or a `bounds` event says otherwise. A post with files is bounded by their `returnMs`.
   */
  private spaceBounds: SpaceBounds = DEFAULT_SPACE_BOUNDS;

  /** The welcome's `chatTimeoutMs` (docs/plans/archive/coding-agent.md R4) once a welcome names one: every chat call's bound. */
  private welcomeChatTimeoutMs: number | undefined;

  constructor(private readonly props: HarnessClientProps) {}

  get requestTimeoutMs(): number {
    return this.props.requestTimeoutMs;
  }

  /** The jobs routes' client (docs/plans/archive/resource-scheduler.md R32), `context.jobs` of an agent this client serves. */
  get jobs(): AgentJobs {
    return jobsClient(this.props);
  }

  /** The dataset routes' client (docs/plans/archive/model-training-team.md R20), for a scripted member whose recipe says `datasets: true`. */
  get datasets(): AgentDatasets {
    return datasetsClient(this.props);
  }

  /** The channel's blackboard entries after `since`; bounded by `signal` and the request timeout. No span. */
  async blackboardRead(
    since: number | undefined,
    signal: AbortSignal,
  ): Promise<BlackboardAnswer<BlackboardReadResponse>> {
    const url = new URL(Routes.agentBlackboard, this.props.environment.harnessUrl);
    if (since !== undefined) url.searchParams.set('since', String(since));
    const response = await this.props.fetch(url, {
      headers: { authorization: `Bearer ${this.props.environment.agentToken}` },
      signal: withTimeout(this.props.requestTimeoutMs, signal),
    });
    return this.blackboardAnswer(response, (body) => body as BlackboardReadResponse);
  }

  /** Posts to the channel's blackboard; the harness takes the author from this agent's token. No span. */
  async blackboardPost(text: string, signal: AbortSignal): Promise<BlackboardAnswer<BlackboardEntry>> {
    const response = await this.props.fetch(new URL(Routes.agentBlackboard, this.props.environment.harnessUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.props.environment.agentToken}` },
      body: JSON.stringify({ text }),
      signal: withTimeout(this.props.requestTimeoutMs, signal),
    });
    return this.blackboardAnswer(response, (body) => (body as BlackboardPostResponse).entry);
  }

  /**
   * Reads its team's notes (docs/plans/archive/team-notes.md R12): `POST /agent/v1/notes/read`, bounded by `signal` and the
   * request timeout. No span.
   */
  notesRead(request: NotesReadRequest, signal: AbortSignal): Promise<NotesAnswer<NotesReadResponse>> {
    return this.notesCall(Routes.agentNotesRead, request, signal);
  }

  /** Writes one note (team-notes R12): `POST /agent/v1/notes/write`; the harness takes the author from the token. No span. */
  notesWrite(request: NotesWriteRequest, signal: AbortSignal): Promise<NotesAnswer<NotesWriteResponse>> {
    return this.notesCall(Routes.agentNotesWrite, request, signal);
  }

  /** 2xx is the value; exactly a NOTES_REFUSALS reason at its own status is data (R12); anything else throws. */
  private async notesCall<T>(route: string, request: object, signal: AbortSignal): Promise<NotesAnswer<T>> {
    const response = await this.props.fetch(new URL(route, this.props.environment.harnessUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.props.environment.agentToken}` },
      body: JSON.stringify(request),
      signal: withTimeout(this.props.requestTimeoutMs, signal),
    });
    if (response.ok) return { ok: true, value: (await response.json()) as T };
    const text = await response.text();
    let refused: { error?: unknown; detail?: unknown };
    try {
      refused = JSON.parse(text) as { error?: unknown; detail?: unknown };
    } catch (parseError) {
      throw new HarnessRequestError(route, response.status, text, { cause: parseError });
    }
    const { error, detail } = refused;
    if (
      typeof error === 'string' &&
      typeof detail === 'string' &&
      Object.hasOwn(NOTES_REFUSALS, error) &&
      NOTES_REFUSALS[error as NotesRefusal] === response.status
    )
      return { ok: false, reason: error as NotesRefusal, detail };
    throw new HarnessRequestError(route, response.status, text);
  }

  /** 2xx is the value; exactly the routes' three refusals are data (R10); any other answer throws HarnessRequestError. */
  private async blackboardAnswer<T>(response: Response, read: (body: unknown) => T): Promise<BlackboardAnswer<T>> {
    if (response.ok) return { ok: true, value: read(await response.json()) };
    const text = await response.text();
    let error: unknown;
    try {
      error = (JSON.parse(text) as { error?: unknown }).error;
    } catch (parseError) {
      throw new HarnessRequestError(Routes.agentBlackboard, response.status, text, { cause: parseError });
    }
    if (
      typeof error === 'string' &&
      Object.hasOwn(BLACKBOARD_REFUSALS, error) &&
      BLACKBOARD_REFUSALS[error as BlackboardRefusal] === response.status
    ) {
      return { ok: false, reason: error as BlackboardRefusal };
    }
    throw new HarnessRequestError(Routes.agentBlackboard, response.status, text);
  }

  /** A `chat` span of the current delivery; outside one it throws NoDeliveryContext and sends nothing. */
  chat(request: ChatRequest): Promise<ChatResponse> {
    return this.props.telemetry.call(
      'chat',
      (traceparent) => this.chatOnce(request, traceparent),
      modelOutcome,
      harnessFailure,
    );
  }

  /**
   * A `chat` span of the current delivery, its text as it is written (chat step 11, R13): the daemon's OpenAI-compatible
   * route, streamed, bounded as a plain chat is; outside a delivery it throws NoDeliveryContext and sends nothing.
   */
  streamChat(request: ChatRequest, onText: (text: string) => void, signal: AbortSignal): Promise<StreamedChat> {
    return this.props.telemetry.call(
      'chat',
      (traceparent) =>
        streamModelChat(
          {
            fetch: this.props.fetch,
            url: new URL(Routes.agentChatCompletions, this.props.environment.harnessUrl),
            authorization: `Bearer ${this.props.environment.agentToken}`,
            traceparent,
            timeoutMs: this.welcomeChatTimeoutMs ?? this.props.chatTimeoutMs,
            model: (stop) => this.modelId(stop),
            refused: (status, body) => new HarnessRequestError(Routes.agentChatCompletions, status, body),
          },
          request,
          onText,
          signal,
        ),
      modelOutcome,
      harnessFailure,
    );
  }

  /** The id of the model the daemon serves, from `GET /agent/v1/models`, asked once and kept. */
  private modelName: string | undefined;

  private async modelId(signal: AbortSignal): Promise<string | ChatFailure> {
    if (this.modelName !== undefined) return this.modelName;
    let response: Response;
    try {
      response = await this.props.fetch(new URL(Routes.agentModels, this.props.environment.harnessUrl), {
        headers: { authorization: `Bearer ${this.props.environment.agentToken}` },
        signal: withTimeout(this.props.requestTimeoutMs, signal),
      });
    } catch (error) {
      // Reaching the harness failed: an expected external failure, returned as data, as for chat.
      return unreached(error);
    }
    await this.requireOk(Routes.agentModels, response);
    let listed: { readonly data?: readonly { readonly id?: unknown }[] };
    try {
      listed = (await response.json()) as typeof listed;
    } catch (error) {
      // The body is read under the same signal as the request: an abort or a bound passed while it is read is told as one
      // before it is sent is — as data — and a body that is no JSON is a defect, thrown.
      if (signal.aborted || (error instanceof DOMException && error.name === 'TimeoutError')) return unreached(error);
      throw error;
    }
    const id = listed.data?.[0]?.id;
    if (typeof id !== 'string' || id === '')
      return { ok: false, reason: 'bad_response', detail: 'the harness lists no model' };
    this.modelName = id;
    return id;
  }

  /** An `embed` span of the current delivery; outside one it throws NoDeliveryContext and sends nothing. */
  embed(texts: readonly string[], purpose: 'query' | 'document'): Promise<EmbedResponse> {
    return this.props.telemetry.call(
      'embed',
      (traceparent) => this.embedOnce({ texts, purpose }, traceparent),
      modelOutcome,
      harnessFailure,
    );
  }

  /**
   * A post with a conversation is a `post` span of the current delivery
   * (outside one it throws NoDeliveryContext and sends nothing); a presence
   * status, with no conversation, is not traced.
   */
  post(request: PostRequest): Promise<ChannelMessage> {
    if (request.conversation === undefined) return this.postOnce(request, undefined);
    return this.props.telemetry.call(
      'post',
      (traceparent) => this.postOnce(request, traceparent),
      () => ({ status: 'ok' }),
      harnessFailure,
    );
  }

  /**
   * A `post` span of the current delivery: an output with files (agent-files R12), bounded at `filesRequestTimeoutMs`
   * and whatever a raise has added to the daemon's return bound (film-crew R32) rather than the 10 s of every other
   * post. A 409 `file_refused` or `returned_full` (R32a) is data; any other refusal throws HarnessRequestError.
   */
  postFiles(request: {
    readonly conversation: string;
    readonly text: string;
    readonly files: readonly string[];
  }): Promise<
    CallResult<ChannelMessage, never> | { readonly ok: false; readonly reason: 'file_refused' | 'returned_full' }
  > {
    return this.props.telemetry.call(
      'post',
      async (traceparent) => {
        const body: PostRequest = {
          conversation: request.conversation,
          kind: 'output',
          text: request.text,
          files: request.files,
        };
        const response = await this.post_(Routes.agentMessages, body, this.filesTimeoutMs(), traceparent);
        if (response.ok)
          return { ok: true as const, value: ((await response.json()) as { message: ChannelMessage }).message };
        const text = await response.text();
        if (response.status === 409) {
          let reason: unknown;
          try {
            reason = (JSON.parse(text) as { reason?: unknown }).reason;
          } catch (parseError) {
            throw new HarnessRequestError(Routes.agentMessages, response.status, text, { cause: parseError });
          }
          if (reason === 'file_refused' || reason === 'returned_full') return { ok: false as const, reason };
          const refused = postRefusal(text);
          if (refused !== undefined) throw new PostRefused(Routes.agentMessages, refused, text);
        }
        throw new HarnessRequestError(Routes.agentMessages, response.status, text);
      },
      (result) => (result.ok ? { status: 'ok' } : { status: 'error', reason: 'refused' }),
      harnessFailure,
    );
  }

  /**
   * The bound on a post with files now (film-crew R32): `filesRequestTimeoutMs`, and whatever a raise has added to the
   * daemon's default 20 s for answering a return — in an image, `returnMs` + RETURN_MARGIN_MS.
   */
  private filesTimeoutMs(): number {
    return this.props.filesRequestTimeoutMs + (this.spaceBounds.returnMs - RETURN_ANSWER_MS);
  }

  /**
   * The bound on a call that has the daemon list the channel's space now (`size`, `space`; film-crew R32): the daemon's
   * own longest answer — its wait for the space's lock, which a return or a write-back may hold, then a docker call
   * for each page of the listing at the entries bound last heard — and the usual request bound more, so the daemon's
   * answer, a busy space's 503 included, comes before the agent gives up.
   */
  private usageTimeoutMs(): number {
    return spaceUsageMs(this.spaceBounds.entries) + this.props.requestTimeoutMs;
  }

  /**
   * Sizes the production's allowance (R32); any refusal throws HarnessRequestError — a 400 naming the figure, or a 503
   * `space_busy` when the space's lock stayed held, after which the call may be made again. No span.
   */
  async size(request: SizeRequest): Promise<SizeResponse> {
    const response = await this.post_(Routes.agentAllowance, request, this.usageTimeoutMs());
    await this.requireOk(Routes.agentAllowance, response);
    return (await response.json()) as SizeResponse;
  }

  /** Says whether a relaunch resumes this agent (R29a); any refusal throws HarnessRequestError. No span. */
  async resume(request: ResumeRequest): Promise<void> {
    const response = await this.post_(Routes.agentResume, request, this.props.requestTimeoutMs);
    await this.requireOk(Routes.agentResume, response);
  }

  /**
   * The channel space as its listing finds it, and colima's disk (R32, R32b); a refusal throws HarnessRequestError,
   * a 503 `space_busy` among them. No span.
   */
  async space(): Promise<SpaceResponse> {
    const response = await this.props.fetch(new URL(Routes.agentSpace, this.props.environment.harnessUrl), {
      headers: { authorization: `Bearer ${this.props.environment.agentToken}` },
      signal: boundedSignal(this.usageTimeoutMs()),
    });
    await this.requireOk(Routes.agentSpace, response);
    return (await response.json()) as SpaceResponse;
  }

  /**
   * A `post` span of the current delivery: POST /agent/v1/agents (R30), bounded at LAUNCH_AGENT_TIMEOUT_MS by a timer
   * of its own. 200 is the handle; a 409 with a launch refusal reason, a 503 (`stopping`) and the bound (`timeout`) are
   * data for the model; anything else — a 400, a 401 — is a defect and throws HarnessRequestError.
   */
  launchAgent(request: AgentLaunchRequest): Promise<LaunchResult> {
    return this.props.telemetry.call(
      'post',
      async (traceparent): Promise<LaunchResult> => {
        const bound = new AbortController();
        const timer = setTimeout(() => {
          bound.abort(new DOMException(`no answer within ${String(LAUNCH_AGENT_TIMEOUT_MS)} ms`, 'TimeoutError'));
        }, LAUNCH_AGENT_TIMEOUT_MS);
        let response: Response;
        let text: string;
        try {
          response = await this.props.fetch(new URL(Routes.agentLaunch, this.props.environment.harnessUrl), {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${this.props.environment.agentToken}`,
              [TRACEPARENT_HEADER]: traceparent,
            },
            body: JSON.stringify(request),
            signal: bound.signal,
          });
          text = await response.text();
        } catch (error) {
          // The bound is the model's to hear (R30): the daemon stops the launch it abandons.
          if (bound.signal.aborted) return { error: 'timeout' };
          throw error;
        } finally {
          clearTimeout(timer);
        }
        if (response.ok) return { handle: (JSON.parse(text) as AgentLaunchResponse).handle };
        if (response.status === 503) return { error: 'stopping' };
        if (response.status === 409) {
          let reason: unknown;
          try {
            reason = (JSON.parse(text) as { reason?: unknown }).reason;
          } catch (parseError) {
            throw new HarnessRequestError(Routes.agentLaunch, response.status, text, { cause: parseError });
          }
          if (typeof reason === 'string' && (LAUNCH_REFUSAL_REASONS as readonly string[]).includes(reason))
            return { error: reason };
        }
        throw new HarnessRequestError(Routes.agentLaunch, response.status, text);
      },
      (result) =>
        'handle' in result
          ? { status: 'ok' }
          : { status: 'error', reason: result.error === 'timeout' ? 'timeout' : 'refused' },
      harnessFailure,
    );
  }

  /** A `post` span of the current delivery: POST /agent/v1/channel/calls. A 409 with a call refusal reason is data. */
  consult(request: ConsultRequest): Promise<CallResult<ConsultResponse>> {
    return this.props.telemetry.call(
      'post',
      async (traceparent) => {
        const response = await this.post_(Routes.agentCalls, request, this.props.requestTimeoutMs, traceparent);
        return this.callAnswer(
          Routes.agentCalls,
          response,
          (reason) => reason,
          (body) => body as ConsultResponse,
        );
      },
      refusedOutcome,
      harnessFailure,
    );
  }

  /** A `post` span of the current delivery: POST /agent/v1/channel/calls/answer. Only call_closed is data (R5). */
  answerCall(request: CallAnswerRequest): Promise<CallResult<CallAnswerResponse, 'call_closed'>> {
    return this.props.telemetry.call(
      'post',
      async (traceparent) => {
        const response = await this.post_(Routes.agentCallAnswer, request, this.props.requestTimeoutMs, traceparent);
        return this.callAnswer(
          Routes.agentCallAnswer,
          response,
          (reason) => (reason === 'call_closed' ? reason : undefined),
          (body) => body as CallAnswerResponse,
        );
      },
      refusedOutcome,
      harnessFailure,
    );
  }

  /** 2xx is the value; a 409 whose reason `accept` takes is data; any other answer throws HarnessRequestError. */
  private async callAnswer<T, R extends CallRefusalReason>(
    route: string,
    response: Response,
    accept: (reason: CallRefusalReason) => R | undefined,
    read: (body: unknown) => T,
  ): Promise<CallResult<T, R>> {
    if (response.ok) return { ok: true, value: read(await response.json()) };
    const text = await response.text();
    if (response.status === 409) {
      let reason: unknown;
      try {
        reason = (JSON.parse(text) as { reason?: unknown }).reason;
      } catch (parseError) {
        throw new HarnessRequestError(route, response.status, text, { cause: parseError });
      }
      // The conversation ended, or an ask waits: the turn ends here, never acting on the refusal as a consult's (R19).
      const refused = postRefusal(text);
      if (refused !== undefined) throw new PostRefused(route, refused, text);
      const accepted =
        typeof reason === 'string' && (CALL_REFUSAL_REASONS as readonly string[]).includes(reason)
          ? accept(reason as CallRefusalReason)
          : undefined;
      if (accepted !== undefined) return { ok: false, reason: accepted };
    }
    throw new HarnessRequestError(route, response.status, text);
  }

  /**
   * A granted module tool's call (docs/plans/archive/extension-modules.md R8), a `post` span of the current delivery, bounded
   * by `signal` (the tool's timeoutMs + 5,000 ms, R10): a 200's answer is the tool's result or its failure reason; a
   * 400 is `invalid_arguments` and a 403 `module_forbidden`, each the model's to read; any other status — a 401
   * included — is a harness defect that fails the turn.
   */
  moduleCall(request: ModuleCallRequest, signal: AbortSignal): Promise<ToolOutcomeLike> {
    return this.props.telemetry.call(
      'post',
      async (traceparent) => {
        const response = await this.props.fetch(new URL(Routes.agentModuleCall, this.props.environment.harnessUrl), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${this.props.environment.agentToken}`,
            [TRACEPARENT_HEADER]: traceparent,
          },
          body: JSON.stringify(request),
          signal,
        });
        if (response.status === 400) return { ok: false as const, reason: 'invalid_arguments' as const };
        if (response.status === 403) return { ok: false as const, reason: 'module_forbidden' as const };
        if (response.status !== 200)
          throw new HarnessRequestError(Routes.agentModuleCall, response.status, await response.text());
        const body = (await response.json()) as ModuleCallResponse;
        if (body.ok) return { ok: true as const, value: body.result };
        if (!(TOOL_FAILURE_REASONS as readonly string[]).includes(body.reason))
          throw new HarnessRequestError(
            Routes.agentModuleCall,
            200,
            `a reason outside the closed set: ${JSON.stringify(body.reason)}`,
          );
        return { ok: false as const, reason: body.reason as ToolFailureReason };
      },
      (result) => (result.ok ? { status: 'ok' } : { status: 'error', reason: 'refused' }),
      harnessFailure,
    );
  }

  private async chatOnce(request: ChatRequest, traceparent: string): Promise<ChatResponse> {
    let response: Response;
    try {
      response = await this.post_(
        Routes.agentChat,
        request,
        this.welcomeChatTimeoutMs ?? this.props.chatTimeoutMs,
        traceparent,
      );
    } catch (error) {
      // Reaching the harness failed: an expected external failure, returned as data.
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      return {
        ok: false,
        reason: timedOut ? 'timeout' : 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    await this.requireOk(Routes.agentChat, response);
    return (await response.json()) as ChatResponse;
  }

  private async embedOnce(request: EmbedRequest, traceparent: string): Promise<EmbedResponse> {
    let response: Response;
    try {
      response = await this.post_(Routes.agentEmbed, request, this.props.chatTimeoutMs, traceparent);
    } catch (error) {
      // Reaching the harness failed: an expected external failure, returned as data, as for chat.
      const timedOut = error instanceof DOMException && error.name === 'TimeoutError';
      return {
        ok: false,
        reason: timedOut ? 'timeout' : 'unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    await this.requireOk(Routes.agentEmbed, response);
    return (await response.json()) as EmbedResponse;
  }

  private async postOnce(request: PostRequest, traceparent: string | undefined): Promise<ChannelMessage> {
    const response = await this.post_(Routes.agentMessages, request, this.props.requestTimeoutMs, traceparent);
    if (response.status === 409) {
      const text = await response.text();
      const refused = postRefusal(text);
      throw refused === undefined
        ? new HarnessRequestError(Routes.agentMessages, 409, text)
        : new PostRefused(Routes.agentMessages, refused, text);
    }
    await this.requireOk(Routes.agentMessages, response);
    return ((await response.json()) as { message: ChannelMessage }).message;
  }

  async ack(deliveryId: string): Promise<void> {
    const body: AckRequest = { deliveryId };
    const response = await this.post_(Routes.agentAck, body, this.props.requestTimeoutMs);
    await this.requireOk(Routes.agentAck, response);
  }

  /**
   * POST /agent/v1/state/save (chat step 11, R51): resolves when the daemon has promoted a checkpoint that began after
   * this call, bounded by STATE_SAVE_MAX_MS. A save it could not make, or an agent being stopped, throws StateSaveError
   * with the reason and whether trying again can work; any other refusal — an agent that persists nothing — throws
   * HarnessRequestError.
   */
  async saveState(): Promise<void> {
    const response = await this.post_(Routes.agentStateSave, {}, STATE_SAVE_MAX_MS);
    if (response.status === 503) {
      const text = await response.text();
      const failure = stateSaveFailure(text);
      throw failure === undefined
        ? new HarnessRequestError(Routes.agentStateSave, 503, text)
        : new StateSaveError(Routes.agentStateSave, 503, text, failure.reason, failure.retryable);
    }
    await this.requireOk(Routes.agentStateSave, response);
  }

  /**
   * POST /agent/v1/channel/erase-thread (chat step 11, R14, R53 to R55, R61): resolves once the daemon has erased the thread
   * from every day file of this channel's transcripts, from the record of unsaved messages of every persisted agent of the
   * channel and from what the applications remember of it, bounded by THREAD_ERASE_MAX_MS. A refusal (403: the agent holds
   * no call or delivery of that user; 400: a thread that is no label) or a record or file that could not be erased (500)
   * throws HarnessRequestError, whose body never names the user or the thread.
   */
  async eraseThread(user: string, thread: string): Promise<void> {
    const response = await this.post_(Routes.agentEraseThread, { user, thread }, THREAD_ERASE_MAX_MS);
    await this.requireOk(Routes.agentEraseThread, response);
  }

  /**
   * POST /agent/v1/api/<id>: the answer to an `api_call` (docs/plans/chat.md, design 5.6), bounded by the request
   * timeout. `gone` when the daemon refuses it with 404 because it gave up on the call: not an error, and never retried.
   * Any other refusal throws HarnessRequestError.
   */
  async apiAnswer(id: string, answer: ApiAnswerRequest): Promise<ApiPosted> {
    return this.postApi(`${Routes.agentApi}/${encodeURIComponent(id)}`, answer);
  }

  /** POST /agent/v1/api/<id>/events: a batch of a stream's events, or its end; answered as {@link apiAnswer} is. */
  async apiEvents(id: string, batch: ApiEventsRequest): Promise<ApiPosted> {
    return this.postApi(`${Routes.agentApi}/${encodeURIComponent(id)}/events`, batch);
  }

  private async postApi(route: string, body: unknown): Promise<ApiPosted> {
    const response = await this.post_(route, body, this.props.requestTimeoutMs);
    if (response.status === 404) {
      await response.text();
      return 'gone';
    }
    await this.requireOk(Routes.agentApi, response);
    return 'posted';
  }

  async roster(): Promise<AgentInfo[]> {
    const response = await this.props.fetch(new URL(Routes.agentRoster, this.props.environment.harnessUrl), {
      headers: { authorization: `Bearer ${this.props.environment.agentToken}` },
      signal: boundedSignal(this.props.requestTimeoutMs),
    });
    await this.requireOk(Routes.agentRoster, response);
    return [...((await response.json()) as RosterResponse).agents];
  }

  async open(name: string, onApi?: (event: ApiInbound) => void): Promise<ChannelSession> {
    const events = this.stream(name)[Symbol.asyncIterator]();
    const {
      handle,
      channel,
      run,
      tools,
      prompt,
      guidance,
      persist,
      resumed,
      modules,
      launch,
      nestedCalls,
      singleConsult,
      answerSchema,
      noPass,
      maxTokens,
      chatTimeoutMs,
      contextSize,
      firstChunkBoundMs,
      idleBoundMs,
      folderTask,
      memberTask,
      bounds,
      spaces,
      notes,
    } = requireWelcome(await events.next());
    this.spaceBounds = bounds ?? DEFAULT_SPACE_BOUNDS;
    // The recipe's own bound on a model call (coding-agent R4), in place of this client's, from now on.
    this.welcomeChatTimeoutMs = chatTimeoutMs;
    // The stream is read continuously, whatever the handler is doing: its idle bound measures the harness's
    // silence, not the agent's pace. (Read only between deliveries, a turn longer than the bound left the
    // heartbeats unread and aborted a healthy stream; found by memory-crowd, 2026-09-27.)
    const queued: Delivery[] = [];
    let ended = false;
    let failure: { readonly error: unknown } | undefined;
    let wake: (() => void) | undefined;
    void (async () => {
      try {
        for (let next = await events.next(); !next.done; next = await events.next()) {
          if (next.value.type === 'delivery') queued.push(next.value.delivery);
          // A raise of the channel space's bounds (film-crew R32): the latest replaces what the agent held.
          else if (next.value.type === 'bounds') this.spaceBounds = requireBounds(next.value);
          // A call to the agent's API, or the daemon giving one up: the API's to answer, never the delivery queue's.
          else if (next.value.type === 'api_call' || next.value.type === 'api_cancel') onApi?.(next.value);
          wake?.();
        }
      } catch (error) {
        // Delivered to the consumer at its next pull, after any delivery already queued.
        failure = { error };
      } finally {
        ended = true;
        wake?.();
      }
    })();
    async function* deliveries(): AsyncIterable<Delivery> {
      for (;;) {
        const next = queued.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (failure !== undefined) throw failure.error;
        if (ended) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
    return {
      handle,
      channel,
      run,
      tools,
      prompt,
      guidance,
      ...(persist === undefined ? {} : { persist }),
      ...(resumed === undefined ? {} : { resumed }),
      modules: modules ?? [],
      ...(launch === undefined ? {} : { launch }),
      ...(nestedCalls === true ? { nestedCalls } : {}),
      ...(singleConsult === true ? { singleConsult } : {}),
      ...(answerSchema === undefined ? {} : { answerSchema }),
      ...(noPass === true ? { noPass } : {}),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(chatTimeoutMs === undefined ? {} : { chatTimeoutMs }),
      ...(contextSize === undefined ? {} : { contextSize }),
      ...(firstChunkBoundMs === undefined ? {} : { firstChunkBoundMs }),
      ...(idleBoundMs === undefined ? {} : { idleBoundMs }),
      ...(folderTask === undefined ? {} : { folderTask }),
      ...(memberTask === undefined ? {} : { memberTask }),
      bounds: () => this.spaceBounds,
      ...welcomeTeamFields({ spaces, notes }),
      deliveries: deliveries(),
    };
  }

  /** Every event on the agent's channel stream, bounded by inactivity. */
  private async *stream(name: string): AsyncIterable<AgentStreamEvent> {
    const controller = new AbortController();
    let stalled = false;
    // Read through a closure, not the `stalled` variable directly: TypeScript's control-flow analysis cannot see
    // that `onIdle` (called later, from a timer) is what sets it, and would otherwise narrow a direct read in the
    // catch block below to the value `stalled` held at declaration, `false`.
    const isStalled = (): boolean => stalled;
    let idle = setTimeout(onIdle, this.props.streamIdleTimeoutMs);
    const idleMs = this.props.streamIdleTimeoutMs;
    function onIdle(): void {
      stalled = true;
      controller.abort();
    }
    try {
      const url = new URL(Routes.agentChannel, this.props.environment.harnessUrl);
      url.searchParams.set('name', name);
      const response = await this.props.fetch(url, {
        headers: { authorization: `Bearer ${this.props.environment.agentToken}` },
        signal: controller.signal,
      });
      await this.requireOk(Routes.agentChannel, response);
      if (response.body === null) throw new HarnessRequestError(Routes.agentChannel, response.status, 'no body');
      const decoder = new TextDecoder();
      let buffered = '';
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        clearTimeout(idle);
        idle = setTimeout(onIdle, idleMs);
        buffered += decoder.decode(chunk, { stream: true });
        let newline = buffered.indexOf('\n');
        while (newline >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          yield JSON.parse(line) as AgentStreamEvent;
          newline = buffered.indexOf('\n');
        }
      }
    } catch (error) {
      if (isStalled()) throw new ChannelStreamStalled(idleMs);
      throw error;
    } finally {
      clearTimeout(idle);
      controller.abort();
    }
  }

  private post_(route: string, body: unknown, timeoutMs: number, traceparent?: string): Promise<Response> {
    return this.props.fetch(new URL(route, this.props.environment.harnessUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.props.environment.agentToken}`,
        ...(traceparent === undefined ? {} : { [TRACEPARENT_HEADER]: traceparent }),
      },
      body: JSON.stringify(body),
      signal: boundedSignal(timeoutMs),
    });
  }

  private async requireOk(route: string, response: Response): Promise<void> {
    if (!response.ok) throw new HarnessRequestError(route, response.status, await response.text());
  }
}

export interface AgentContext {
  /** This agent's handle on the channel, e.g. `hewo-1`. */
  readonly handle: string;
  readonly channel: string;
  /**
   * The daemon's run id (docs/plans/archive/film-crew.md R4a): 8 hex characters, new at each daemon start. A record an agent
   * wrote under another run was written before a restart.
   */
  readonly run: string;
  /** Its recipe's system prompt, its role text (docs/plans/archive/collaborating-agents.md R1): the persona's `role`. */
  readonly prompt: string;
  /** Its recipe's full-text documents (R2): the persona's `guidance`. */
  readonly guidance: readonly GuidanceDocument[];
  readonly model: ModelClient;
  readonly post: (request: PostRequest) => Promise<ChannelMessage>;
  /**
   * Hands this agent its next unit (docs/plans/archive/film-crew.md R3a): an internal message to its own handle, in the
   * conversation of the delivery in hand, which the channel gives it as a new delivery once it has acked this one. For
   * a scripted image whose recipe names `selfDelivery: true`; the channel refuses it from any other (a
   * HarnessRequestError), and it counts one agent post. It throws when no delivery is in hand.
   */
  readonly continueWith: (text: string) => Promise<ChannelMessage>;
  /**
   * Asks the daemon to save this agent's persisted folders as it does after a message (docs/plans/chat.md, step 11;
   * design 5.12; R51, R52), and resolves once a checkpoint that began after this call is promoted. For a handler that
   * changes data outside a message — an application's API call — and must not answer success until the change is on disk.
   * Calls made within 2,000 ms of each other share a checkpoint; a save the daemon cannot make throws StateSaveError
   * (`retryable` says whether asking again can work), and an agent that persists nothing throws HarnessRequestError.
   *
   * What the checkpoint copies is whatever the persisted folders hold when it begins, and the harness does not pause the
   * agent: what is in them must be whole at every moment — a file written beside its place and renamed into it, a
   * database copied with its own backup, never a half-written one — and the change must be on disk (written, closed,
   * renamed) before `saveState` is called. A save that outlasts the call's 15 s leaves the page `timeout`, which is
   * retryable, so a handler must give the same result when it is repeated.
   */
  readonly saveState: () => Promise<void>;
  /**
   * Erases one user's one thread from everywhere the daemon keeps it (docs/plans/chat.md, step 11; design 5.13; R14, R53,
   * R55, R61). It covers:
   * - the channel's transcripts: every line of the thread — messages, model calls, tool calls and the end of a
   *   conversation — from every one of the 14 days' files, and no other: not the same thread's id of another user, not a
   *   line that has no thread. The thread's conversations open now are erased too, and nothing more is written of them; a
   *   new message to the same thread is a new conversation and is written;
   * - the record of unsaved messages of every persisted agent of the channel, running or not: that user's messages of that
   *   thread leave it, so no restart sends one to an agent again, or writes it back to the transcripts. A message the
   *   channel had already queued for an agent is still delivered to it once;
   * - what the applications remember of it: the prompts that were not sent. Not the pages' sends by their key: each holds
   *   a hash of the text and no more, and keeping it is what makes a page's repeat of a send, after the erase, post nothing.
   *
   * It answers once all of them are done. `thread` is a send's label, 1 to 64 of `A-Z a-z 0-9 _ -`. Allowed only for a user
   * whose call or delivery the agent holds now, on the agent's own channel: any other is a HarnessRequestError (403), and
   * nothing is read. A record or a file that cannot be erased throws one (500) after the others are done; asking again
   * erases the rest.
   *
   * It removes nothing the agent keeps itself: what the agent copied of the thread — into its memory, its workspace, its
   * notes or the blackboard, a file, a log, or a message in another thread — is its own to remove. Nor does it cover the
   * files attached to the thread's messages or returned in its conversations: the channel's files are the channel's own, and
   * stay until they are deleted as any file is.
   */
  readonly eraseThread: (user: string, thread: string) => Promise<void>;
  /**
   * `context.model.chat` with the model's text as it is written (docs/plans/chat.md, step 11; design 5.11; R13): `onText` is
   * told each piece of the reply, in order, as it is read; `signal` stops the call. It is the daemon's OpenAI-compatible
   * route (`POST /agent/v1/chat/completions`, streamed), so hanging up is what stops the model. The answer is `chat`'s — the
   * whole text and the tool calls, whole, or a failure (`timeout`, `unavailable`, …) — and the same refusals throw
   * (HarnessRequestError). An abort closes the request and answers the text so far with `stopped: true` (an empty stop
   * before the first byte; none once the stream has ended whole); a stream that is cut before its end is the failure
   * `unavailable`, never a short success, and the pieces it did give were said. A `request` with `audio` or a run `model`
   * throws: the route cannot say them. Like `chat` it belongs to the delivery in hand.
   */
  readonly streamChat: (
    request: ChatRequest,
    onText: (text: string) => void,
    signal: AbortSignal,
  ) => Promise<StreamedChat>;
  /**
   * Sizes the production's allowance for the conversation of the delivery in hand (docs/plans/archive/film-crew.md R32), from
   * the count of **every** unit not yet finished: each figure becomes the larger of its current value and what is
   * used or held now plus the allowance's base plus the counted units, so a call with fewer units lowers nothing. For
   * a scripted member of a team whose `team.json` declares an `allowance`; the figures as the call left them. It throws
   * when no delivery is in hand, and a refusal throws HarnessRequestError: a 400 for an unknown unit, a count that is
   * not a non-negative whole number or units that would size a figure past what a channel is sized to (`SIZED_MAX`),
   * and a 503 `space_busy` when the space's lock stayed held for the daemon's 60 s — a return or a write-back had it
   * — after which the call may be made again. The daemon lists the space to answer, so the call is bounded at the
   * daemon's own longest answer and the usual request bound more (130 s for a space of up to 10,000 entries).
   */
  readonly size: (request: { readonly units: Readonly<Record<string, number>> }) => Promise<SizeResponse>;
  /**
   * The channel space as its listing finds it — its bytes and entries — and the free bytes and size of colima's one
   * data disk, which every channel and image shares (R32, R32b): a threshold at the moment it is read, never a
   * reservation. A lead reads it before each unit (`spaceFullPost` in src/shared/allowance.ts). Bounded and refused
   * as `size` is: a 503 `space_busy` throws HarnessRequestError, and the call may be made again.
   */
  readonly space: () => Promise<SpaceResponse>;
  /**
   * Its team's notes (docs/plans/archive/team-notes.md R12): undefined but for a member launched with a team whose team.json
   * declares `notes`. Its read and write fill `conversation` from the delivery in hand and throw when none is; a
   * refusal is data, `{ok: false, reason, detail}`.
   */
  readonly notes?: AgentNotes;
  /**
   * Says whether a relaunch resumes this agent in the production of the delivery in hand (docs/plans/archive/film-crew.md
   * R29a): `true` once it starts and at every resume, `false` when it is done or the user stops it. The daemon keeps
   * the record — the conversation's user, the conversation and its input — in the channel's state directory; after a
   * stop, the team launched again with its files restored is sent its `resume.text` from that user. For the entry
   * member of a team whose `team.json` declares `resume`; it throws when no delivery is in hand, and a refusal throws
   * HarnessRequestError.
   */
  readonly resume: (on: boolean) => Promise<void>;
  /** Opens a call from the delivery in hand (docs/plans/archive/agent-calls.md R2); a refusal is data. */
  readonly consult: (request: ConsultRequest) => Promise<CallResult<ConsultResponse>>;
  /** Answers or passes the call question in hand (R5); call_closed is data, any other refusal throws. */
  readonly answerCall: (request: CallAnswerRequest) => Promise<CallResult<CallAnswerResponse, 'call_closed'>>;
  /** The agent's log (its stdout): `call.refused` and `call.answer_late` go here. */
  readonly log: AgentLog;
  /**
   * An output with files from /channel (agent-files R12): posted, or refused with nothing posted — `file_refused` for a
   * file of the reply, `returned_full` when the channel's allowance keeps no more returned files (film-crew R32a).
   */
  readonly replyWithFiles: (request: {
    readonly conversation: string;
    readonly text: string;
    readonly files: readonly string[];
  }) => Promise<FilesReplyResult>;
  /** The other online agents on the channel right now, with what each does. */
  readonly roster: () => Promise<AgentInfo[]>;
  /**
   * The channel's jobs (docs/plans/archive/resource-scheduler.md R32): start a granted job command, read, wait for, cancel,
   * collect or discard a job of this channel; each request bounded as R32 bounds it, a refusal returned as data. For a
   * scripted image: no tool is offered to a model for them. A member that waits has a `messageTimeoutMs` above its
   * longest single wait.
   */
  readonly jobs: AgentJobs;
  /**
   * Launches a recipe its grant names, for the delivery `delivery` it holds (docs/plans/archive/patterns-phase-3.md R30): the
   * handle, or `{error}` for the model. Its decide() takes it as `launchAgent` when the turn offers launch_agent.
   */
  readonly launchAgent: (delivery: string, recipe: string) => Promise<LaunchResult>;
  /** Its recipe names `nestedCalls: true` (docs/plans/archive/patterns-phase-3.md R33): its persona's call turns offer consult. */
  readonly nestedCalls: boolean;
  /**
   * Its recipe names `noPass: true` (docs/plans/archive/agent-calls.md R4 as amended 2026-10-31): its call turns offer no
   * pass, and their frame says a consult to it is always its answer.
   */
  readonly noPass: boolean;
  /**
   * The most tokens one of its model calls may ask for: its recipe's `maxTokens`, else DEFAULT_MAX_TOKENS
   * (docs/plans/archive/nonneural-3d-modeler.md R26(e)). The daemon refuses a call asking for more.
   */
  readonly maxTokens: number;
  /** Its recipe's `chatTimeoutMs` (docs/plans/archive/coding-agent.md R4), as its welcome gave it; undefined when it names none. */
  readonly chatTimeoutMs?: number;
  /** Its chat model's `serve.contextSize` (coding-agent R4), as its welcome gave it; undefined for a provider's model. */
  readonly contextSize?: number;
  /** Its chat model's two silence bounds (coding-agent R4), as its welcome gave them; for a loop image's agent alone. */
  readonly firstChunkBoundMs?: number;
  readonly idleBoundMs?: number;
  /** Its recipe's `folderTask` (coding-agent R14), as its welcome gave it: a folder task's bounds. */
  readonly folderTask?: FolderTask;
  /** Its recipe's `memberTask` (coding-team R34), as its welcome gave it: a member session's bounds. */
  readonly memberTask?: FolderTask;
  /**
   * Its recipe names `singleConsult: true` (docs/plans/archive/nonneural-3d-modeler.md R15a): its consult tool takes one member per
   * call, and decide() refuses a call naming more as a correction.
   */
  readonly singleConsult: boolean;
  /** Its recipe's `answerSchema` (docs/plans/archive/image-generation.md R34): its reply takes these fields; undefined for `text`. */
  readonly answerSchema?: AnswerSchema;
  /** The tools its recipe selects, offered after the channel tools and run in decide()'s tool rounds. */
  readonly tools: AgentTools;
  /**
   * Its granted module tools as its welcome offered them (docs/plans/archive/image-generation.md R4), unchanged: a laddered
   * pack command's `ladder` says which rungs fit this launch, for a script that chooses one.
   */
  readonly modules: readonly ModuleToolOffer[];
  /**
   * Registers work this delivery started that goes on after the handler
   * returns (the memory image's remember). On SIGTERM the agent waits for it,
   * within its drain bound, before it exits; a task that rejects is logged at
   * error as `agent.background_failed`, named by `name`.
   */
  readonly background: (name: string, task: Promise<unknown>) => void;
}

export type DeliveryHandler = (delivery: Delivery, context: AgentContext) => Promise<void>;

/** The agent's process as serveAgent needs it: where SIGTERM arrives, and how to exit. */
export interface AgentProcess {
  /** Calls `listener` on SIGTERM; returns the function that stops listening. */
  onTerminate(listener: () => void): () => void;
  exit(code: number): void;
}

/**
 * An agent's main runs its agent through this: a failure is reported, then the process exits 1 at once. Setting
 * only `process.exitCode` left a failed agent running — its channel stream and timers keep Node's loop alive — dead
 * but connected until the harness's delivery bound killed it (found by agent-persistence's agent suite,
 * 2026-09-29: 111 s after a turn failed `ToolCallInvalid`). Exiting at once lets the harness see the exit and end
 * the conversation with its reply now.
 */
export async function exitOnFailure(
  run: () => Promise<void>,
  process: AgentProcess,
  report: (error: unknown) => void,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    report(error);
    process.exit(1);
  }
}

/** The real process, for an agent's main. */
export function nodeAgentProcess(process: NodeJS.Process): AgentProcess {
  return {
    onTerminate(listener) {
      process.once('SIGTERM', listener);
      return () => process.off('SIGTERM', listener);
    },
    exit: (code) => process.exit(code),
  };
}

/** The tools an image implements: its manifest (image.json, staged beside its code) and one handler per declared tool. */
interface ImageTools {
  readonly manifest: ImageManifest;
  readonly handlers: Readonly<Record<string, ImageToolHandler>>;
}

/** /workspace is missing or not a writable directory: the agent cannot start (docs/plans/archive/agent-tools.md R15). */
export class WorkspaceUnavailable extends Error {
  constructor(
    readonly dir: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(`the workspace ${dir} ${detail}; every agent image creates it, owned by the user the agent runs as`, options);
    this.name = 'WorkspaceUnavailable';
  }
}

/** /channel is missing or not a writable directory: the agent cannot start (docs/plans/archive/agent-files.md R10). */
export class ChannelSpaceUnavailable extends Error {
  constructor(
    readonly dir: string,
    detail: string,
    options?: ErrorOptions,
  ) {
    super(
      `the channel file space ${dir} ${detail}; the harness mounts it in every agent container, owned by the user the agent runs as`,
      options,
    );
    this.name = 'ChannelSpaceUnavailable';
  }
}

/** Checks the channel's file space is a directory the agent can write (R10), as requireWorkspace checks /workspace. */
async function requireChannelSpace(dir: string): Promise<void> {
  try {
    await requireWorkspace(dir);
  } catch (error) {
    if (error instanceof WorkspaceUnavailable)
      throw new ChannelSpaceUnavailable(
        dir,
        present(
          error.message.slice(`the workspace ${dir} `.length).split(';')[0],
          'the first semicolon-separated segment',
        ),
        { cause: error },
      );
    throw error;
  }
}

/** Checks the agent's workspace is a directory it can write. */
async function requireWorkspace(dir: string): Promise<void> {
  let isDirectory: boolean;
  try {
    isDirectory = (await stat(dir)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new WorkspaceUnavailable(dir, 'does not exist', { cause: error });
    throw error;
  }
  if (!isDirectory) throw new WorkspaceUnavailable(dir, 'is not a directory');
  try {
    await access(dir, constants.W_OK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES' || (error as NodeJS.ErrnoException).code === 'EROFS') {
      throw new WorkspaceUnavailable(dir, 'is not writable', { cause: error });
    }
    throw error;
  }
}

/** A notes route's answer (docs/plans/archive/team-notes.md R12): the value, or a NOTES_REFUSALS refusal with its detail. */
export type NotesAnswer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: NotesRefusal; readonly detail: string };

/**
 * `context.notes` (docs/plans/archive/team-notes.md R12): its team's kinds as the welcome gave them, and a read and a write
 * that fill `conversation` from the delivery in hand and throw when none is. Bounded by the request timeout.
 */
interface AgentNotes {
  readonly kinds: WelcomeNotes['kinds'];
  readonly read: (request: Omit<NotesReadRequest, 'conversation'>) => Promise<NotesAnswer<NotesReadResponse>>;
  readonly write: (request: Omit<NotesWriteRequest, 'conversation'>) => Promise<NotesAnswer<NotesWriteResponse>>;
}

/**
 * `context.notes` over a client (helper of {@link serveAgent}, team-notes R12): the welcome's kinds, and each call's
 * `conversation` the delivery in hand's.
 */
function agentNotes(
  notes: WelcomeNotes,
  client: ServeAgentProps['client'],
  inHand: () => Delivery | undefined,
): AgentNotes {
  const { notesRead, notesWrite } = client;
  if (notesRead === undefined || notesWrite === undefined)
    throw new Error('the welcome names team notes, and this client cannot reach them: a defect in the agent');
  const conversation = (call: string): string => {
    const delivery = inHand();
    if (delivery === undefined)
      throw new Error(`notes.${call}: no delivery is in hand, so there is no conversation to name`);
    return delivery.message.conversation;
  };
  return {
    kinds: notes.kinds,
    read: (request) =>
      notesRead.call(client, { ...request, conversation: conversation('read') }, new AbortController().signal),
    write: (request) =>
      notesWrite.call(client, { ...request, conversation: conversation('write') }, new AbortController().signal),
  };
}

/** The two posts an API's calls are answered with, over a client that has them; a client that has not is a defect in the agent. */
function apiWireOf(client: ServeAgentProps['client']): ApiWire {
  const { apiAnswer, apiEvents } = client;
  if (apiAnswer === undefined || apiEvents === undefined)
    throw new Error('serveAgent was given an API and a client that cannot post its answers: a defect in the agent');
  return {
    apiAnswer: (id, answer) => apiAnswer.call(client, id, answer),
    apiEvents: (id, batch) => apiEvents.call(client, id, batch),
    boundMs: client.requestTimeoutMs,
  };
}

/** What serveAgent does with the agent's API (helper of {@link serveAgent}): the stream's events in, the session started, ended. */
interface ApiLink {
  /** Joins the channel as `client.open` does, giving it the API's sink only when the agent serves one: an agent with none calls `open` as it always did. */
  readonly open: (name: string) => Promise<ChannelSession>;
  /** Starts the API once the agent's context exists, and gives it the events that arrived before. */
  readonly start: (context: AgentContext, track: ApiHost['track']) => void;
  /** Ends the API's calls and streams; nothing for an agent with none, or before it started. Idempotent. */
  readonly stop: () => Promise<void>;
}

/** The agent's API wired to its client, or a link that does nothing. Throws for a client that cannot answer a call. */
function apiLink(props: ServeAgentProps): ApiLink {
  const { api, client, log } = props;
  if (api === undefined)
    return { open: (name) => client.open(name), start: () => undefined, stop: () => Promise.resolve() };
  const wire = apiWireOf(client);
  // The events that arrive before the context exists wait here, and are given to the session in order once it does.
  const backlog: ApiInbound[] = [];
  let session: ApiSession | undefined;
  // `receive` never throws, but one that did would end the channel stream's reader, and with it every delivery: an
  // error here is logged, and the stream goes on.
  const receive = (live: ApiSession, event: ApiInbound): void => {
    try {
      live.receive(event);
    } catch (error) {
      log.error('api.receive_failed', { error });
    }
  };
  // Told each `api_call` and `api_cancel` of the channel stream, from the moment the welcome is read.
  const sink = (event: ApiInbound): void => {
    if (session === undefined) backlog.push(event);
    else receive(session, event);
  };
  return {
    open: (name) => client.open(name, sink),
    start: (context, track) => {
      const started = api.start({ context, log, wire, track });
      session = started;
      for (const event of backlog.splice(0)) receive(started, event);
    },
    stop: () => session?.stop() ?? Promise.resolve(),
  };
}

/** Reads an image's manifest, staged at app/images/<name>/image.json beside its compiled code. */
export async function readImageManifest(file: URL): Promise<ImageManifest> {
  return parseImageManifest(JSON.parse(await readFile(file, 'utf8')), file.pathname);
}

export interface ServeAgentProps {
  readonly client: ModelClient &
    ChannelClient &
    BlackboardClient & {
      moduleCall(request: ModuleCallRequest, signal: AbortSignal): Promise<ToolOutcomeLike>;
      /** `context.jobs` (resource-scheduler R32): HarnessClient's; a client without it gives one rejecting every call. */
      readonly jobs?: AgentJobs;
      /** `context.notes`' routes (team-notes R12): HarnessClient's; required when the welcome names notes. */
      notesRead?: HarnessClient['notesRead'];
      notesWrite?: HarnessClient['notesWrite'];
      /** The routes `props.api`'s calls are answered with (docs/plans/chat.md, design 5.6): HarnessClient's; required when `api` is set. */
      apiAnswer?: HarnessClient['apiAnswer'];
      apiEvents?: HarnessClient['apiEvents'];
    };
  readonly telemetry: AgentTelemetry;
  /** The base name the agent joins the channel under. */
  readonly name: string;
  readonly handler: DeliveryHandler;
  readonly process: AgentProcess;
  /** Told the handle, for the agent's own log. Default: nothing. */
  readonly onJoined?: (session: { handle: string; channel: string }) => void;
  /** The tools the image implements (none: an empty manifest and no handlers). */
  readonly imageTools: ImageTools;
  /** The directory /workspace names: `/workspace` in a container (R9, R15). */
  readonly workspace: string;
  /** The directory /channel names, or null while no channel space is mounted (docs/plans/archive/agent-files.md). */
  readonly channelSpace: string | null;
  /**
   * Test seam only: the directory `/spaces` names, where the team's spaces the welcome names are mounted
   * (docs/plans/archive/model-training-team.md R29). A container passes none: they are at `/spaces/<name>`.
   */
  readonly spacesRoot?: string;
  /** Where tool failures, crashes and file writes are recorded: the agent's log (R4, R9). */
  readonly log: AgentLog;
  /** On SIGTERM, how long to wait for started work before exiting: AGENT_DRAIN_MS in an image. */
  readonly drainMs: number;
  /**
   * The routes the agent serves to an application's page (docs/plans/chat.md, step 6): `serveApi`'s result, the `api` an
   * image exports from `src/api.ts`. Its calls arrive on the channel stream and are answered beside the deliveries; a
   * call a SIGTERM finds running is work the drain waits for. Absent — the default — the agent serves no API, and the
   * stream's `api_call` events are ignored.
   */
  readonly api?: ServedApi;
  /**
   * docs/plans/archive/coding-agent.md R21: when set, each delivery that arrives while another is in hand goes here at once,
   * with the one in hand, and is acked when it returns, never waiting in the queue while its bound runs; the handler
   * keeps the one in hand. Absent — the default — deliveries are handled one at a time.
   */
  readonly whileBusy?: (delivery: Delivery, inHand: Delivery, context: AgentContext) => Promise<void>;
}

/** What serveWhileBusy's race reads when the delivery in hand has finished. */
const FREED = Symbol('freed');

/**
 * serveAgent's loop with whileBusy (docs/plans/archive/coding-agent.md R21): one delivery in hand at a time, started without
 * waiting for it; each that arrives meanwhile goes to `busy` with the one in hand. The in-hand delivery's failure ends
 * the loop at once, as the plain loop's does; at the stream's end it waits for the one in hand.
 */
async function serveWhileBusy(
  deliveries: AsyncIterable<Delivery>,
  start: (delivery: Delivery) => Promise<void>,
  busy: (delivery: Delivery, inHand: Delivery) => Promise<void>,
  stopping: () => boolean,
): Promise<void> {
  const iterator = deliveries[Symbol.asyncIterator]();
  let next = iterator.next();
  let current: { readonly delivery: Delivery; readonly done: Promise<typeof FREED> } | undefined;
  for (;;) {
    // The task in hand first: when it has finished and the next delivery is also in, the delivery is the handler's,
    // never answered busy for a task already done (the review's R1-RELIABILITY-001). Promise.race takes the first of
    // two already settled by its order.
    const read = current === undefined ? await next : await Promise.race([current.done, next]);
    if (read === FREED) {
      current = undefined;
      continue;
    }
    if (read.done === true || stopping()) break;
    next = iterator.next();
    if (current === undefined) {
      const done = start(read.value).then((): typeof FREED => FREED);
      // Observed here so a failure while a busy reply is made is never unhandled; the next race rethrows it.
      done.catch(() => undefined);
      current = { delivery: read.value, done };
    } else await busy(read.value, current.delivery);
  }
  if (current !== undefined) await current.done;
}

/** 128 + SIGTERM's number: how a process ended by SIGTERM exits. */
export const SIGTERM_EXIT_CODE = 143;

/** Work the agent has started and not finished, by name: the delivery in hand and its background tasks. */
class StartedWork {
  private readonly names = new Map<number, string>();
  private next = 0;
  private waiters: (() => void)[] = [];

  add(name: string, task: Promise<unknown>): void {
    const id = this.next++;
    this.names.set(id, name);
    const done = (): void => {
      this.names.delete(id);
      if (this.names.size === 0) for (const wake of this.waiters.splice(0)) wake();
    };
    // Only settling is observed here; the task's owner handles its outcome.
    task.then(done, done);
  }

  get unfinished(): string[] {
    return [...this.names.values()];
  }

  /** Resolves once nothing is unfinished, including work added while waiting. */
  idle(): Promise<void> {
    return this.names.size === 0 ? Promise.resolve() : new Promise((resolve) => this.waiters.push(resolve));
  }
}

/**
 * The welcome's folder and member task fields a handler's context carries (docs/plans/archive/coding-agent.md R4, R14;
 * coding-team R34): those it gave.
 */
function folderTaskFields(
  session: ChannelSession,
): Pick<
  AgentContext,
  'chatTimeoutMs' | 'contextSize' | 'firstChunkBoundMs' | 'idleBoundMs' | 'folderTask' | 'memberTask'
> {
  const { chatTimeoutMs, contextSize, firstChunkBoundMs, idleBoundMs, folderTask, memberTask } = session;
  return {
    ...(chatTimeoutMs === undefined ? {} : { chatTimeoutMs }),
    ...(contextSize === undefined ? {} : { contextSize }),
    ...(firstChunkBoundMs === undefined ? {} : { firstChunkBoundMs }),
    ...(idleBoundMs === undefined ? {} : { idleBoundMs }),
    ...(folderTask === undefined ? {} : { folderTask }),
    ...(memberTask === undefined ? {} : { memberTask }),
  };
}

/**
 * The agent's main loop. Joins the channel as `name`, then handles deliveries
 * one at a time, each as a `delivery` span; after its handler returns, it
 * flushes the spans (bounded, never failing the turn) and acks it. A handler
 * that throws is not acked: its span ends `handler_failed`, the spans are
 * flushed, and the error ends the loop — the process exits non-zero, and the
 * harness takes the agent off the channel and reports why (PRINCIPLES §9 —
 * fail loudly, never limp on). The one exception is PostRefused, which the
 * handler's post met for the conversation's end or a waiting ask (R19, R24):
 * logged `post.refused`, the turn ends normally and the delivery is acked.
 * Returns, after a last flush, when the harness closes the stream.
 *
 * On SIGTERM (the harness stopping it) it starts no new delivery and waits,
 * up to `drainMs`, for the work already started — the delivery in hand, to
 * its ack, and every task registered with `context.background` — logging
 * `agent.draining` and then `agent.drained`; work still unfinished at the
 * bound is logged at error as `agent.drain_incomplete`, naming each piece
 * (PRINCIPLES §11: never dropped silently). Then it flushes and exits 143.
 */
export async function serveAgent(props: ServeAgentProps): Promise<void> {
  const { client, telemetry, handler, log } = props;
  const work = new StartedWork();
  let terminated: Promise<void> | undefined;
  // The API's calls, answered beside the deliveries (docs/plans/chat.md, design 5.6); an agent with none has a link that does nothing.
  const apiOfAgent = apiLink(props);
  const drainThenExit = async (): Promise<void> => {
    const started = work.unfinished;
    if (started.length > 0) {
      log.info('agent.draining', { work: started, drainMs: props.drainMs });
      let timer: NodeJS.Timeout | undefined;
      const bound = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout');
        }, props.drainMs);
      });
      const outcome = await Promise.race([work.idle(), bound]);
      clearTimeout(timer);
      if (outcome === 'timeout') {
        const unfinished = work.unfinished;
        log.error('agent.drain_incomplete', {
          unfinished,
          drainMs: props.drainMs,
          error: new Error(`stopping with work unfinished after ${String(props.drainMs)} ms: ${unfinished.join(', ')}`),
        });
      } else {
        log.info('agent.drained', { work: started });
      }
    }
    // A call still running at the bound is answered `agent_stopping`, and a stream ended, before the process goes.
    await apiOfAgent.stop();
    await telemetry.flush();
    props.process.exit(SIGTERM_EXIT_CODE);
  };
  const stopListening = props.process.onTerminate(() => {
    terminated ??= drainThenExit();
  });
  try {
    // An agent that cannot run its tools never joins the channel (R1, R15): its workspace, then the channel's file
    // space (agent-files R10), each a directory it can write, before the channel stream opens.
    await requireWorkspace(props.workspace);
    if (props.channelSpace !== null) await requireChannelSpace(props.channelSpace);
    checkImageTools(props.imageTools.manifest, props.imageTools.handlers);
    const session = await apiOfAgent.open(props.name);
    const available = new Map<string, ToolImplementation>([
      ...fileTools({
        workspace: props.workspace,
        channelSpace: props.channelSpace,
        channelBounds: session.bounds,
        // Its team's spaces (model-training-team R29), each the folder its container mounts it at.
        spaces: (session.spaces ?? []).map((space) => ({
          ...space,
          dir: `${props.spacesRoot ?? SPACES_ROOT}/${space.name}`,
        })),
        handle: session.handle,
        log,
      }),
      ...blackboardTools(client),
      ...props.imageTools.manifest.tools.map((declared): [string, ToolImplementation] => [
        declared.name,
        imageTool(declared, present(props.imageTools.handlers[declared.name], `handler for tool "${declared.name}"`)),
      ]),
      // Granted module tools (extension-modules R10): offered after the selected tools, in the recipe's order.
      ...moduleTools(session.modules, client),
    ]);
    // A selected channel tool is offered with the agent's own and posted by the turn, never run as a tool (agent-files R12).
    // A launch grant's tool comes after the selected and granted tools (patterns-phase-3 R29), run by decide(), not as a tool.
    const launch = session.launch;
    if (launch !== undefined && client.launchAgent === undefined)
      throw new Error('the welcome carries a launch grant, and this client cannot launch: a defect in the agent');
    const tools = new AgentTools({
      selected: [
        ...session.tools,
        ...session.modules.map((m) => m.name),
        ...(launch === undefined ? [] : [LAUNCH_AGENT]),
      ],
      available,
      channel: new Map([
        [REPLY_WITH_FILES, REPLY_WITH_FILES_TOOL],
        [ASK_USER, ASK_USER_TOOL],
        ...(launch === undefined ? [] : [[LAUNCH_AGENT, launchAgentTool(launch.recipes)] as const]),
      ]),
      channelFileProblem: (path) => channelFileProblem(props.channelSpace, path),
      log,
    });
    // A persisted agent's ack follows the background work its delivery started (agent-persistence R10).
    const persisted = session.persist !== undefined;
    let turnTasks: Promise<unknown>[] | undefined;
    // Announce ourselves: the harness counts an agent as online from this message.
    await client.post({ kind: 'status', text: ONLINE_STATUS });
    props.onJoined?.({ handle: session.handle, channel: session.channel });
    // The delivery the handler is working on, one at a time (the loop below): what continueWith follows (film-crew R3a).
    let inHand: Delivery | undefined;
    const context: AgentContext = {
      handle: session.handle,
      channel: session.channel,
      run: session.run,
      prompt: session.prompt,
      guidance: session.guidance,
      model: client,
      post: (request) => client.post(request),
      continueWith: (text) => {
        if (inHand === undefined)
          throw new Error('continueWith: no delivery is in hand, so there is no unit for a next one to follow');
        return client.post({
          conversation: inHand.message.conversation,
          kind: 'internal',
          text,
          to: session.handle,
        });
      },
      size: (request) => {
        if (inHand === undefined) throw new Error('size: no delivery is in hand, so there is no conversation to size');
        return client.size({ conversation: inHand.message.conversation, units: request.units });
      },
      space: () => client.space(),
      ...(session.notes === undefined ? {} : { notes: agentNotes(session.notes, client, () => inHand) }),
      resume: (on) => {
        if (inHand === undefined)
          throw new Error('resume: no delivery is in hand, so there is no production to resume');
        return client.resume({ conversation: inHand.message.conversation, resume: on });
      },
      saveState: () => {
        if (client.saveState === undefined)
          throw new Error('saveState: this client cannot save: a defect in the agent');
        return client.saveState();
      },
      eraseThread: (user, thread) => {
        if (client.eraseThread === undefined)
          throw new Error('eraseThread: this client cannot erase: a defect in the agent');
        return client.eraseThread(user, thread);
      },
      streamChat: (request, onText, signal) => {
        if (client.streamChat === undefined)
          throw new Error('streamChat: this client cannot stream: a defect in the agent');
        return client.streamChat(request, onText, signal);
      },
      consult: (request) => client.consult(request),
      answerCall: (request) => client.answerCall(request),
      log,
      replyWithFiles: async (request) => {
        const result = await client.postFiles(request);
        if (result.ok) return { ok: true };
        // The model is told file_refused and nothing else; the file and the rule are in the daemon's log (R12). A
        // script is told which: `returned_full` is its allowance's to raise, not a file's fault (film-crew R32a).
        log.warn('files.reply_refused', {
          conversation: request.conversation,
          files: request.files.length,
          reason: result.reason,
        });
        return { ok: false, reason: result.reason };
      },
      roster: () => client.roster(),
      jobs: client.jobs ?? NO_JOBS,
      nestedCalls: session.nestedCalls === true,
      singleConsult: session.singleConsult === true,
      ...(session.answerSchema === undefined ? {} : { answerSchema: session.answerSchema }),
      noPass: session.noPass === true,
      maxTokens: session.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...folderTaskFields(session),
      launchAgent: (delivery, recipe) => {
        if (client.launchAgent === undefined)
          throw new Error('launch_agent offered with no way to launch: a defect in the agent');
        return client.launchAgent({ delivery, recipe });
      },
      tools,
      modules: session.modules,
      background: (name, task) => {
        work.add(name, task);
        turnTasks?.push(task);
        task.catch((error: unknown) => {
          log.error('agent.background_failed', { task: name, error });
        });
      },
    };
    apiOfAgent.start(context, (name, task) => {
      work.add(name, task);
    });
    // A post the channel refused for the conversation's end or a waiting ask (R19, R24) ends the turn here, normally:
    // said once, and the delivery acked.
    const run = async (delivery: Delivery): Promise<void> => {
      try {
        await handler(delivery, context);
      } catch (error) {
        if (!(error instanceof PostRefused)) throw error;
        log.warn('post.refused', { conversation: delivery.message.conversation, reason: error.reason });
      }
    };
    const handle = async (delivery: Delivery): Promise<void> => {
      turnTasks = persisted ? [] : undefined;
      inHand = delivery;
      try {
        await telemetry.inDelivery(delivery, () => run(delivery));
        // Settled, whatever their outcome: a failed task is logged by background(), and the ack says the turn is over.
        if (turnTasks !== undefined) await Promise.allSettled(turnTasks);
      } catch (error) {
        await telemetry.flush();
        throw error;
      } finally {
        turnTasks = undefined;
        inHand = undefined;
      }
      await telemetry.flush();
      await client.ack(delivery.deliveryId);
    };
    // Registered before the handler starts, so a SIGTERM at any point of the turn waits for it.
    const started = (delivery: Delivery): Promise<void> => {
      let finished!: () => void;
      work.add(`delivery ${delivery.deliveryId}`, new Promise<void>((resolve) => (finished = resolve)));
      return handle(delivery).finally(finished);
    };
    if (props.whileBusy === undefined) {
      for await (const delivery of session.deliveries) {
        // Stopping: a delivery not yet started is left unacked, for the harness to count as abandoned.
        if (terminated !== undefined) break;
        await started(delivery);
      }
    } else {
      await serveWhileBusy(
        session.deliveries,
        started,
        async (delivery, inHand) => {
          await telemetry.inDelivery(delivery, async () => {
            try {
              await present(props.whileBusy, 'whileBusy')(delivery, inHand, context);
            } catch (error) {
              if (!(error instanceof PostRefused)) throw error;
              log.warn('post.refused', { conversation: delivery.message.conversation, reason: error.reason });
            }
          });
          await telemetry.flush();
          await client.ack(delivery.deliveryId);
        },
        () => terminated !== undefined,
      );
    }
    if (terminated !== undefined) {
      await terminated;
      return;
    }
    await telemetry.flush();
  } finally {
    // The calls and streams still open are ended, whatever ended the agent: a failed handler included.
    await apiOfAgent.stop();
    stopListening();
  }
}

// The wire contract between the three parties: the `asha` CLI, the daemon,
// and the agents running in containers. Both sides of every call import these
// types, so a change here is a change to every consumer — treat it as a
// published surface (PRINCIPLES §10). Browser-safe: it imports only modules that import nothing, so the portal's
// page loads it too (docs/plans/archive/portal.md R15); traceIdFor, which needs node:crypto, is in trace-id.ts.

import { present } from './assert-present.js';

/** Paths of the daemon's two APIs. */
/** A folder image's task bounds (docs/plans/archive/coding-agent.md R14), as its recipe names them and its welcome carries them. */
export interface FolderTask {
  /** The most model calls one task's opencode may make through the shim. */
  readonly callLimit: number;
  /** One opencode session's bound. */
  readonly opencodeBoundMs: number;
  /** The container's `--memory` and `--memory-swap`, in GiB. */
  readonly memoryGiB: number;
  /** The container's `--cpus`. */
  readonly cpus: number;
}

export const Routes = {
  // Control API — CLI to daemon.
  health: '/v1/health',
  conversations: '/v1/conversations',
  channel: '/v1/channel',
  /** A channel's file space, made ready before an upload: an SSE stream of SpaceEvent (docs/plans/archive/agent-files.md R3a). */
  channelSpace: '/v1/channel/space',
  /** POST: a message's attachments, one upload (R3a). GET `<this>/<id>`: a file an agent returned (R12a). */
  channelFiles: '/v1/channel/files',
  // Agent API — container to daemon, bearer-token authenticated.
  agentChannel: '/agent/v1/channel',
  agentMessages: '/agent/v1/channel/messages',
  agentAck: '/agent/v1/channel/ack',
  /** Open a call: consult one to ten agents (docs/plans/archive/agent-calls.md R2). */
  agentCalls: '/agent/v1/channel/calls',
  /** A callee's answer or pass, from the call question it holds (R5). */
  agentCallAnswer: '/agent/v1/channel/calls/answer',
  agentChat: '/agent/v1/model/chat',
  agentEmbed: '/agent/v1/model/embed',
  /** OpenAI's chat completion, a strict subset, onto agentChat's core (docs/plans/openai-compatible-endpoint.md R1). */
  agentChatCompletions: '/agent/v1/chat/completions',
  /** OpenAI's model list: the calling agent's chat model alone (R15). */
  agentModels: '/agent/v1/models',
  /**
   * POST, no body: a folder member's copy-in of its folder's checked-out branch, for the delivery its traceparent
   * names (docs/plans/archive/coding-agent.md R12). JSON once its work ends: CopyInAnswer, or a RepoRefusal at 200.
   */
  agentRepoCopyIn: '/agent/v1/repo/copy-in',
  /** POST CopyOutRequest: the same delivery's copy-out, checked and delivered (R20, R24, R25): CopyOutAnswer or a RepoRefusal. */
  agentRepoCopyOut: '/agent/v1/repo/copy-out',
  /**
   * POST InstallRequest `{manager, inputs, timeoutMs}`: a workspace team's folder member's install, once a run, in the
   * daemon's two containers (docs/plans/coding-team.md R36). JSON once both stages end: InstallAnswer, or a RepoRefusal
   * at 200.
   */
  agentWorkspaceInstall: '/agent/v1/workspace/install',
  agentRoster: '/agent/v1/channel/agents',
  /** A production sizes its allowance from the units it still has to make (docs/plans/film-crew.md R32). */
  agentAllowance: '/agent/v1/channel/allowance',
  /** What the listing of the caller's channel space finds, and colima's disk (R32, R32b). */
  agentSpace: '/agent/v1/channel/space',
  /** A team's entry member says whether a relaunch resumes it (docs/plans/film-crew.md R29a). */
  agentResume: '/agent/v1/channel/resume',
  /** OTLP/HTTP JSON spans from an agent (docs/plans/archive/otel-traces.md R9). */
  agentTraces: '/agent/v1/traces',
  /** The caller's channel's blackboard: GET reads, POST appends (docs/plans/archive/agent-tools.md R10). */
  agentBlackboard: '/agent/v1/blackboard',
  /**
   * POST NotesReadRequest: a team member reads its team's notes (docs/plans/archive/team-notes.md R6): NotesReadResponse at 200,
   * or a NotesRefused at its NOTES_REFUSALS status. Agent token only.
   */
  agentNotesRead: '/agent/v1/notes/read',
  /** POST NotesWriteRequest: a declared writer adds one note (team-notes R6, R7): NotesWriteResponse, or a NotesRefused. */
  agentNotesWrite: '/agent/v1/notes/write',
  /** A granted module tool's call (docs/plans/extension-modules.md R8): one JSON answer, never a stream. */
  agentModuleCall: '/agent/v1/modules/call',
  /**
   * POST `<this>`: a job started; GET `<this>/<id>[?waitMs=]`: a job of the caller's channel; POST `<this>/<id>/cancel`,
   * `<this>/<id>/collect` and `<this>/<id>/discard` (docs/plans/archive/resource-scheduler.md R24, R25, R29, R30). Agent token only.
   */
  agentJobs: '/agent/v1/jobs',
  /**
   * POST `{job, path, sha256, size, base, peakGiB, chatTemplateSha256}`: a file of the caller's channel's own succeeded
   * job served as a run model; DELETE `{model}`: it stopped and removed (docs/plans/model-training-team.md R33). Agent
   * token only; only the member its pack's `runModels` names. JSON at 200: `{ok: true, model, server}`, `{ok: true}`,
   * or a refusal `{ok: false, reason, ...}`.
   */
  agentRunModels: '/agent/v1/run-models',
  /**
   * POST `{repo, measure}`: a public dataset's current revision staged into the caller's team's data folder, at
   * `run/datasets/<owner>--<name>@<12 of the revision>/` (docs/plans/model-training-team.md R20). Agent token only; only a
   * scripted member whose recipe says `datasets: true`. JSON at 200: `{ok: true, entry, repo, revision, files}`, or a
   * refusal or failure `{ok: false, reason, field?, detail}`.
   */
  agentDatasetsStage: '/agent/v1/datasets/stage',
  /**
   * POST `{query}`: at most 10 repositories of the dataset host, from one request bounded at 30,000 ms
   * (docs/plans/model-training-team.md R20). Agent token only; only a scripted member whose recipe says `datasets: true`.
   * JSON at 200: `{ok: true, results: [{id, licences, size, downloads}]}`, or a refusal or failure
   * `{ok: false, reason, field?, detail}`.
   */
  agentDatasetsSearch: '/agent/v1/datasets/search',
  /** POST `<this>/<id>/cancel`: any channel's job stopped (resource-scheduler R25). Control credential. */
  jobs: '/v1/jobs',
  /** GET: the scheduler's last reading, holders, foreign claims, GPU and jobs (resource-scheduler R33). Control credential. */
  resources: '/v1/resources',
  /**
   * GET: the models the daemon's agents need now, by catalogue id: the set a telemetry sample names (the web plan
   * cloud-connect-wake-telemetry R28), a ModelsInUseResponse. What `asha --cloud status` prints. Control credential.
   */
  modelsInUse: '/v1/models-in-use',
  /** An agent launches a recipe its launch grant names onto its channel (docs/plans/archive/patterns-phase-3.md R30). Agent token only. */
  agentLaunch: '/agent/v1/agents',
  /** GET `<this>/<id>`: a pending approval request; POST `<this>/<id>`: its approval (R12 (b)). Control credential. */
  approvals: '/v1/approvals',
  /** A metered module's opt-in (R18b, R36). Control credential. */
  modulesEnable: '/v1/modules/enable',
  /**
   * POST `{how, agreement}`: the user's yes to a launch's `licences_not_agreed` refusal, appended to the home's licence
   * agreement (docs/plans/licence-agreement.md R4). Control credential only.
   */
  licences: '/v1/licences',
  // Control API — launching an agent without posting a message.
  agents: '/v1/agents',
  /** Saved state: listing, and resetting or erasing one user (docs/plans/archive/agent-persistence.md R5, R16). */
  state: '/v1/state',
  stateReset: '/v1/state/reset',
  /** GET `?team=<team>[&kind=<kind>][&channel=<c>&user=<id>]`: a team's notes, a NotesListResponse (team-notes R17). */
  notes: '/v1/notes',
  // The portal's control routes (docs/plans/archive/portal.md R6, R10, R14).
  /** POST: the daemon's stop, as `--stop`'s SIGTERM begins it: 202 `{pid}`, then the stop (R14). */
  stop: '/v1/stop',
  /**
   * POST `{channel}`: every agent on one channel stopped, then every model server no agent needs, the daemon left
   * running: an SSE stream of ChannelStopEvent (docs/plans/archive/portal-demo-stop.md R1–R3).
   */
  channelStop: '/v1/channel/stop',
  /** POST: the page's failure report, `{reason, detail}`: 204 (R6). */
  portalErrors: '/v1/portal/errors',
  /** GET `?channel=<name>`: each online agent's telemetry on the channel, TelemetryResponse (R10). */
  telemetry: '/v1/telemetry',
  /** GET `?channel=<name>[&since=<id>]`: one channel's blackboard, a BlackboardReadResponse (docs/plans/archive/patterns-phase-4.md R1). */
  blackboard: '/v1/blackboard',
  /** GET: every recipe and team the daemon can launch, a DefinitionsResponse (docs/plans/archive/portal-scene-chat.md R13). */
  definitions: '/v1/definitions',
  /** GET: every pattern demo the daemon's root holds, a DemosResponse (portal-scene-chat R16). */
  demos: '/v1/demos',
  /** GET: every agent workflow the daemon's root holds, a WorkflowsResponse (docs/plans/archive/workflows.md R2). */
  workflows: '/v1/workflows',
  /**
   * GET: the applications the daemon serves, the contract and the local host's capabilities, an AppsResponse
   * (docs/plans/applications.md, Version 1, R58). Control credential.
   */
  apps: '/v1/apps',
  /**
   * GET `?app=<slug>`: the application's run and its channel's newest 50 messages, an AppRunResponse (R59). POST
   * `{app}`: its team started on its channel, an SSE stream of AppRunEvent (R60). Control credential.
   */
  appsRun: '/v1/apps/run',
} as const;

/** Environment variables the harness sets on every agent container. */
export const AgentEnv = {
  harnessUrl: 'ASHA_URL',
  agentToken: 'ASHA_AGENT_TOKEN',
} as const;

/**
 * Bound on one model call made by an agent, end to end through the harness (each image's `HarnessClient`). Three times
 * the slowest observed time of the longest call an agent may make (the owner, 2026-11-18, film-crew decision 86: "Just
 * add 2x-3x buffer on top of whatever is observed, for agent timeouts."): the 27B's normal write, a 4,096-token prompt
 * and 4,096 tokens out (decision record film-crew-writers-call-bound), at the slowest rates a 27B call was seen at on the
 * studio, 138 prompt tokens a second and 5.80 generated in an answered call
 * (evals/probes/first-call-timeouts-2026-11-18/README.md): 735.9 s, three times 2,207.7 s, up to the whole minute.
 * (60,000 from 2026-09-27 until then, sized from uncontended calls of 1 to 21 s; it cut the 27B's long writes, D205.)
 */
export const AGENT_CHAT_TIMEOUT_MS = 2_220_000;

/**
 * The range a recipe's own `chatTimeoutMs` may name (docs/plans/archive/coding-agent.md R4): from 60,000 ms to
 * AGENT_CHAT_TIMEOUT_MS. The welcome carries it, and the agent's SDK bounds each model call by it in place of its own.
 */
export const RECIPE_CHAT_TIMEOUT_MIN_MS = 60_000;

/**
 * The margin a loop image's agent adds to each of its chat model's two silence bounds, the welcome's
 * `firstChunkBoundMs` and `idleBoundMs`, to make opencode's `headerTimeout` and `chunkTimeout` and the loop shim's own
 * silence bounds (docs/plans/archive/coding-agent.md R6, R8, as amended 2026-11-26 for the owner's record
 * `model-ladder-call-timeout`, (a)): the gateway ends a silent call first and says why. The record gives no figure;
 * 5,000 ms, the margin the gateway's bounds keep under the SDK's own (model-gateway/index.ts), is the lead's call.
 * A loop recipe names no `chatTimeoutMs` (R4): its calls have no clock on the whole call.
 */
export const LOOP_SILENCE_MARGIN_MS = 5_000;

/**
 * Stopping an agent (docs/architecture/channel.md#stop). The harness sends its
 * container SIGTERM and, AGENT_STOP_GRACE_MS later, SIGKILL (`docker stop
 * --timeout`). On SIGTERM the agent SDK waits up to AGENT_DRAIN_MS for the work
 * it has started — the delivery in hand and its background tasks, such as a
 * memory write — logs at error whatever is unfinished, and exits. The drain
 * covers one whole model call at AGENT_CHAT_TIMEOUT_MS plus the span flush (a
 * call begun just before SIGTERM can finish), every image's bound since the
 * default image's 180 s was lowered to it (2026-11-17, decision record
 * chat-margin-default-image); it is shorter than the grace, so an agent
 * exits by itself, having said what it left undone, before it is killed.
 * Only work in flight is waited for: an agent with none exits at once. Since
 * the call bound was raised (2026-11-18, film-crew decision 86) a stop of an
 * agent in the middle of a long write can take up to 2,225 s; it was 65 and
 * 70 s until then. A loop image's model call has no whole-call bound
 * (docs/plans/archive/coding-agent.md R4, R6, as amended 2026-11-26 for the owner's
 * record `model-ladder-call-timeout`), so the drain does not cover one: a
 * coding call still in flight when the drain ends is cut, its answer lost,
 * and the delivery logged unfinished at error (coding-agent R26); the figures
 * stay as they are.
 * (First set at 20 s; the review of 86ea40d measured 215 of 4,468 memory-suite
 * chats over 20 s, p99 32 s, max 56 s, so 20 s would have cut calls the client
 * still allowed.)
 */
export const AGENT_DRAIN_MS = 2_225_000;
export const AGENT_STOP_GRACE_MS = 2_230_000;

/**
 * How long the supervisor waits for an agent's container to exit after its channel stream closed with no stop begun
 * by the daemon (docs/plans/archive/patterns-phase-3.md R11): an exit in that time is a crash, logged `agent.exited_unexpectedly`
 * and never a drain's kill; none begins today's drain stop. Over 15 times the slowest exit measured after a stream
 * closed (132 ms, the plan's probe K).
 */
export const RESTART_EXIT_WAIT_MS = 2_000;

/**
 * A persisted agent's stop (docs/plans/archive/agent-persistence.md R10). The daemon waits, without signalling the
 * container, for the ack of its delivery in flight — until STATE_FULL_ACK_MS into a full stop, and until
 * STATE_BOUNDED_ACK_MS into the bounded stop (docs/plans/persistent-macos.md R20, whose abandon is at 35 s) —
 * then checkpoints it, each checkpoint bounded by STATE_STOP_CHECKPOINT_MS (about five times the slowest snapshot
 * measured, 944 ms p95 for 256 MB of channel files, probe E2d), then stops the container with `drain` and the
 * whole seconds left until the stop's container deadline (STATE_FULL_GRACE_MS into a full stop), never fewer than
 * STATE_STOP_MIN_GRACE_MS: the SDK's 2 s span-flush bound (TRACE_LIMITS.flushTimeoutMs) and 1 s to exit. A persisted
 * agent's full stop sums to 65 + 5 s, the container's grace overlapping the channel's 5 s checkpoint to 75 s, then the
 * reclaim (about 1 s) and the model servers' 10 s: 86 s. An agent that is not persisted, draining one model call at its
 * bound, sets the CLI's 2,250 s (`timing.serverStopMs`): its 2,230 s grace, the channel's final checkpoint, which waits
 * for it (`fullStopDeadlines`), 5 s, then the reclaim and the model servers: 2,246 s.
 *
 * The full stop's two waits were AGENT_DRAIN_MS and AGENT_STOP_GRACE_MS until those were raised with the model-call
 * bound (2026-11-18, docs/plans/film-crew.md decision 86); they keep their 65 and 70 s (agent-persistence R10, A8a): a
 * persisted agent's stop saves its state rather than finishing its call, and a call still running at 65 s is lost there
 * as it was before (debt D205).
 */
export const STATE_FULL_ACK_MS = 65_000;
export const STATE_FULL_GRACE_MS = 70_000;
export const STATE_BOUNDED_ACK_MS = 30_000;
export const STATE_STOP_CHECKPOINT_MS = 5_000;
export const STATE_STOP_MIN_GRACE_MS = 3_000;

/** What a recipe may persist for its agent (R1): its memory tiers and its /workspace. */
export const AGENT_ASSETS = ['memory', 'workspace'] as const;
export type AgentAsset = (typeof AGENT_ASSETS)[number];
/** What a team may persist for its channel (R1): the blackboard and the channel file space. */
export const CHANNEL_ASSETS = ['board', 'files'] as const;
export type ChannelAsset = (typeof CHANNEL_ASSETS)[number];

/**
 * The first line of a re-sent message's framing (R9 (e), the owner's answer to `resume-duplicate-actions`): the
 * agent is told it is a retry, so it can check before acting again.
 */
export const RETRY_LINE = 'This message was sent before the harness restarted; some of its work may already be done.';

/**
 * The first line of the framing of a message the channel re-sends to an agent its supervisor restarted
 * (docs/plans/archive/patterns-phase-3.md R12), as RETRY_LINE is a persisted re-send's: the agent can check before acting again.
 */
export const RESTART_LINE = 'This message was sent before you were restarted; some of its work may already be done.';

/** How long a conversation waits for the user's answer to an ask (docs/plans/archive/patterns-phase-3.md R24): ten minutes. */
export const ASK_WINDOW_MS = 600_000;

/** The channel a message or watch uses when none is named. */
export const DEFAULT_CHANNEL = 'main';

/** Channel names, and the base names agents choose for themselves. */
export const NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

// ------------------------------------------------------------------ channel

/**
 * - `input`: the user's message, injected into the channel by the CLI. Starts a conversation.
 * - `internal`: agent to agents. The user sees it only as progress.
 * - `output`: agent to the user — a reply the CLI prints.
 * - `status`: an agent announcing itself ("Hi"), that it has taken
 *   on work in a conversation ("ok"), or that it passes ("pass: …");
 *   and the harness's statuses posted as the agent's (demo-scene-refresh
 *   R6, R14, R16). Shown to the user and watchers; never delivered to
 *   agents.
 */
export type MessageKind = 'input' | 'internal' | 'output' | 'status';

/**
 * Users have IDs on a channel like agents have handles. A user may name
 * themselves (`user=alice`, or `user=user-3` to be that user again);
 * otherwise the harness issues a new `user-<n>` — never one issued before on
 * the channel, because agents will keep memory keyed on user IDs. No agent
 * may join under this base name.
 */
export const USER_BASE = 'user';

/**
 * Why `base` cannot be an agent's base name on a channel, or undefined when it can: it matches NAME_PATTERN and is not
 * USER_BASE. `Channel.join` checks with it, and so does a launch grant's recipe id (docs/plans/archive/patterns-phase-3.md R29),
 * which becomes the launched agent's base name.
 */
export function agentBaseNameProblem(base: string): string | undefined {
  return NAME_PATTERN.test(base) && base !== USER_BASE
    ? undefined
    : `"${base}" is not a usable agent name (${String(NAME_PATTERN)}, not "${USER_BASE}")`;
}

/**
 * The harness's own handle on every channel. It posts one `output` when a
 * conversation ends with no agent having replied to the user, saying what each
 * agent did. No user may take this ID, and no agent handle can equal it
 * (agent handles are always <base>-<n>).
 */
export const HARNESS_HANDLE = 'asha';

/** The user-ID rule's reasons, one per rule (cli-interactive R16): the CLI and `Channel.claimUser` give the same. */
export const USER_ID_REASONS = {
  pattern: 'a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens',
  issued: 'user-<n> is the form the harness issues',
  number: 'only an issued ID (user-<n>) may end in -<number>',
  harness: '"asha" is the harness\'s own name',
  // Number.MAX_SAFE_INTEGER, written out: the reason is what the CLI and the daemon print.
  range: 'the number in user-<n> is at most 9007199254740991',
} as const;

/** `user-<n>`: an issued user ID, `<n>` a number from 1 with no leading zero. */
const ISSUED_USER_ID = new RegExp(`^${USER_BASE}-[1-9][0-9]*$`);

/**
 * The `<n>` of an issued-form ID `user-<n>`, or undefined for any other ID. Past Number.MAX_SAFE_INTEGER it is
 * rounded (`user-9007199254740993` reads as 2^53), and rule (5) of userIdProblem refuses the ID: only an ID that rule
 * accepts names the number the user typed.
 */
export function issuedUserNumber(id: string): number | undefined {
  return ISSUED_USER_ID.test(id) ? Number(id.slice(USER_BASE.length + 1)) : undefined;
}

/**
 * What is wrong with `id` as a user ID, or undefined when nothing is. The rules, in order: (1) NAME_PATTERN; (2) for
 * the CLI's default only (the converted login name), not the issued form; (3) no -<number> ending but an issued ID's;
 * (4) not the harness's handle; (5) an issued ID's number at most Number.MAX_SAFE_INTEGER — the user ledger records
 * that number, past the bound `n + 1 === n`, so the ledger would issue one ID forever, and its file would no longer
 * load (the s1 review's R1-DESIGN-026). A typed `user-3` is allowed; a login name that converts to it is not.
 */
export function userIdProblem(id: string, props: { readonly isDefault: boolean }): string | undefined {
  if (!NAME_PATTERN.test(id)) return USER_ID_REASONS.pattern;
  const issued = issuedUserNumber(id);
  if (props.isDefault && issued !== undefined) return USER_ID_REASONS.issued;
  if (issued === undefined && /-\d+$/.test(id)) return USER_ID_REASONS.number;
  if (id === HARNESS_HANDLE) return USER_ID_REASONS.harness;
  if (issued !== undefined && !Number.isSafeInteger(issued)) return USER_ID_REASONS.range;
  return undefined;
}

/**
 * A login name converted to fit the user-ID rule, character by character and nothing else: ASCII `A`–`Z` lowercased,
 * each `.` and `_` made `-`, every other character kept — no trimming, dropping, truncating or collapsing, and no
 * lowercasing beyond ASCII, whose result would depend on the Unicode tables of the Node release.
 */
export function loginNameToUserId(name: string): string {
  return name.replace(/[A-Z._]/g, (c) => (c === '.' || c === '_' ? '-' : c.toLowerCase()));
}

interface MessageBase {
  readonly id: string;
  /** The channel it was posted on. */
  readonly channel: string;
  /** The sender's handle: a user's (`user-1`) or an agent's (`hewo-1`). */
  readonly from: string;
  /**
   * Who it is for: one agent's handle, or null for everyone on the channel.
   * An `output` message is always for the user who started the conversation.
   */
  readonly to: string | null;
  readonly kind: MessageKind;
  readonly text: string;
  /** ISO-8601. */
  readonly at: string;
}

// ------------------------------------------------------------------ calls

/** Most addressees of one call (docs/plans/archive/agent-calls.md R11). */
export const CALL_MAX_ADDRESSEES = 10;
/** Most characters of one answer to a call (R5, R11). */
export const CALL_MAX_ANSWER_CHARS = 1_000;
/**
 * The most tokens one model call may ask to generate (`maxTokens`), for an agent whose recipe names no `maxTokens`
 * (docs/architecture/recipes.md; docs/plans/nonneural-3d-modeler.md R26(e)).
 */
export const DEFAULT_MAX_TOKENS = 4_096;
/** The most a recipe's `maxTokens` may name: a thinking model's thinking, then its answer (R26(e)). */
export const RECIPE_MAX_TOKENS_LIMIT = 32_768;

/**
 * What became of one addressee of a call (R7), recorded once: it answered, it
 * passed, its question's delivery expired, it left the channel, or it acked
 * the question without answering.
 */
export type CallOutcome = 'answered' | 'passed' | 'timed_out' | 'left' | 'unanswered';

/** One request of a call: its addressee and the text it is asked. */
export interface CallRequest {
  readonly to: string;
  readonly text: string;
}

/** One addressee's outcome in a gather, in request order. */
export interface GatherAnswer {
  readonly from: string;
  readonly outcome: CallOutcome;
  /** For `answered`: the answer. */
  readonly text?: string;
  /** For `passed`: the reason given. */
  readonly reason?: string;
  /** For `left`: the channel's detail. */
  readonly detail?: string;
}

/**
 * The mark the channel sets on a message that belongs to a call; only the
 * channel sets it. A `question` is delivered to one addressee; an `answer` is
 * shown to watchers and delivered to no agent; a `gather` is delivered to the
 * caller once every addressee has an outcome, holding them all (R3, R7, R8).
 * The `context` is the message the caller was handling when it consulted —
 * never a gather (R3).
 */
export type CallMark =
  | { readonly id: string; readonly role: 'question' }
  | { readonly id: string; readonly role: 'answer'; readonly outcome: 'answered' }
  | {
      readonly id: string;
      readonly role: 'gather';
      readonly context: { readonly from: string; readonly text: string };
      readonly requests: readonly CallRequest[];
      readonly answers: readonly GatherAnswer[];
      /**
       * A singleConsult caller's earlier calls in this conversation, in order, each by its requests (each text cut to
       * GATHER_EARLIER_ASKED_CHARS) and its answers (docs/plans/nonneural-3d-modeler.md R15a): each turn is context-free, so
       * without them a caller consulting its members one at a time cannot see which it has already consulted, what
       * it asked each and what each answered. At most the conversation's last GATHER_EARLIER_MAX calls; absent on a
       * first gather and on every gather to any other caller.
       */
      readonly earlier?: readonly {
        readonly requests: readonly CallRequest[];
        readonly answers: readonly GatherAnswer[];
      }[];
      /**
       * On a nested call's gather (docs/plans/archive/patterns-phase-3.md R34, R35): the call whose question its caller held when
       * it consulted, and that question's asker. The gather is then a call turn answering `asker`.
       */
      readonly parent?: { readonly id: string; readonly asker: string };
      /**
       * The addressees its caller may consult no more in this conversation (the teams audit's PAT-0, debt D41): its
       * recipe's `maxConsultsPerCallee`, `limit`, and each handle consulted that many times in it, in the order each
       * was first consulted. Absent when the caller's recipe names no cap or nobody has reached it.
       */
      readonly capped?: { readonly limit: number; readonly handles: readonly string[] };
    };

/** How deep calls nest (R34): a granted callee's consult is a call of depth 2, and no deeper call is opened. */
export const CALL_MAX_DEPTH = 2;

/**
 * The most earlier calls a conversation keeps for its singleConsult callers' gathers (docs/plans/nonneural-3d-modeler.md
 * R15a): its last 12, each by its answers (at most 10 of 1,000 characters), so a gather's `earlier` stays bounded.
 */
export const GATHER_EARLIER_MAX = 12;

/**
 * The most a recipe's `maxConsultsPerCallee` may be (PAT-0): 32, a conversation's default posts budget, which 16
 * consults of one callee already spend.
 */
export const MAX_CONSULTS_PER_CALLEE_LIMIT = 32;

/**
 * The consult cap's closing instruction (PAT-0; the lead's decision (b) of 2026-12-08, open to the owner's overrule):
 * the last line of a capped gather and of a capped consult's refusal. Refused by the cap, P8's writer on
 * qwen3-8b-q4_k_m replied with a new draft its critic never saw; this tells it to finish on what was reviewed.
 */
export const CONSULT_CAP_FINISH =
  'Finish now: call reply, from what your consults have brought you; if you were revising a draft, reply with the last draft you sent for review, word for word, never a new one no one has reviewed.';

/**
 * A capped addressee's last exchange with its caller, as a capped gather and a capped consult's refusal quote it
 * (PAT-0): what the caller last sent it and its answer, so the model has the last reviewed work in hand. `cut` when
 * the request is a singleConsult caller's earlier one the daemon may have cut to GATHER_EARLIER_ASKED_CHARS, so the
 * model is not told a cut draft is whole.
 */
export const consultCapExchange = (callee: string, sent: string, answer: string, cut: boolean): readonly string[] => [
  cut
    ? `The last you sent ${callee}, its first ${String(GATHER_EARLIER_ASKED_CHARS)} characters: ${sent}`
    : `The last you sent ${callee}: ${sent}`,
  `${callee}'s answer: ${answer}`,
];

/**
 * What a caller's model is told when it consults an addressee its recipe's `maxConsultsPerCallee` no longer lets it
 * consult in the conversation (PAT-0): the tool result of that consult, word for word — the refusal, the callee's last
 * exchange when the gather in hand holds it (`exchange`, consultCapExchange's lines), and CONSULT_CAP_FINISH.
 */
export const consultCapText = (callee: string, limit: number, exchange: readonly string[]): string =>
  [
    `consult refused: ${callee} has been consulted ${String(limit)} ${limit === 1 ? 'time' : 'times'} in this conversation, the most your recipe allows (maxConsultsPerCallee ${String(limit)}); do not consult it again.`,
    ...exchange,
    CONSULT_CAP_FINISH,
  ].join('\n');

/**
 * How much of each request text an earlier call keeps (docs/plans/nonneural-3d-modeler.md R15a, amended 2026-10-27): enough
 * for a designer's `review build-<n> round <r>`, so its context-free turn can read the round it asked for last; a
 * longer text is cut, so a conversation's kept requests stay bounded.
 */
export const GATHER_EARLIER_ASKED_CHARS = 200;

/** The most images one model call, and one turn's `look_at` calls together, may carry (docs/plans/nonneural-3d-modeler.md R10). */
export const MAX_CHAT_IMAGES = 12;

/**
 * The most sounds one model call, and one turn's `listen_to` calls together, may carry (docs/plans/film-crew.md R35):
 * R44's reel consult hears up to four listening pieces.
 */
export const MAX_CHAT_AUDIO = 4;

/**
 * Why the channel refused a consult, a call's answer, or a callee's other post
 * — the `reason` of a 409 `{error, reason}` (docs/plans/archive/agent-calls.md R2, R5,
 * R6). Nothing is posted or recorded.
 */
export const CALL_REFUSAL_REASONS = [
  // consult (R2)
  'not_holding_delivery',
  'nested_call',
  'unknown_handle',
  'self_addressed',
  'duplicate_addressee',
  'too_many_addressees',
  'empty_text',
  'call_open',
  'post_budget',
  // answer (R5)
  'not_a_call',
  'answer_too_large',
  'call_closed',
  // a callee's internal or output post (R6)
  'call_answer_only',
  // a post or consult that would take a persisted recipient's record of unsaved deliveries past its bound
  // (docs/plans/archive/agent-persistence.md R9 (a))
  'pending_full',
  // any agent post, consult or answer in a conversation the harness has ended (docs/plans/archive/patterns-phase-3.md R18)
  'conversation_ended',
  // an ask in a conversation one of whose asks already waits for the user (R24)
  'ask_open',
  // a consult of an addressee its caller's recipe's maxConsultsPerCallee no longer allows in the conversation (PAT-0)
  'consult_cap',
] as const;

/** One of CALL_REFUSAL_REASONS: why the channel refused a consult or a call's answer. */
export type CallRefusalReason = (typeof CALL_REFUSAL_REASONS)[number];

/** `POST /agent/v1/channel/calls`: consult, while handling `delivery`, each addressee with its text. */
export interface ConsultRequest {
  readonly delivery: string;
  readonly requests: readonly CallRequest[];
}

/** 200 to a consult: the call's id, minted by the channel, and the questions posted, in request order. */
export interface ConsultResponse {
  readonly call: string;
  readonly messages: readonly string[];
}

/** `POST /agent/v1/channel/calls/answer`: the callee's answer, or its pass with a reason, to the question it holds as `delivery`. */
export type CallAnswerRequest =
  { readonly delivery: string; readonly text: string } | { readonly delivery: string; readonly pass: string };

/** 200 to an answer: the answer posted (internal, to the caller), or the pass status posted. */
export interface CallAnswerResponse {
  readonly message: ChannelMessage;
}

/** One file attached to a user's input, as the agents receive it: where it lies in /channel (docs/plans/archive/agent-files.md R9). */
export interface Attachment {
  /** `/channel/upload-<16 hex>/<name>`. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** One file an agent returned with its reply (R12): fetched by its id from `GET /v1/channel/files/<id>` (R12a). */
export interface ReturnedFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/** A message that belongs to a conversation — every kind can. */
export interface ConversationMessage extends MessageBase {
  /** On a user's input only: the files attached to it, each at its /channel path (agent-files R9). */
  readonly attachments?: readonly Attachment[];
  /** On an agent's output only: the files it returned with it (agent-files R12). */
  readonly files?: readonly ReturnedFile[];
  /** Set by the channel alone on a call's question, answer and gather (docs/plans/archive/agent-calls.md). */
  readonly call?: CallMark;
  /** The id of the `input` message this conversation started with. */
  readonly conversation: string;
  /**
   * The user the conversation belongs to: the one who started it. The channel
   * sets it on the input and on every message after it — agents' messages to
   * each other, statuses, replies — and nobody else can. It is how an agent
   * knows whose data (e.g. memory) a message may touch, however many agents it
   * passed through. Unique only within its channel: scope by (channel, user).
   */
  readonly user: string;
  /**
   * Set by the channel alone on a user's input re-sent after a restart (docs/plans/archive/agent-persistence.md R9 (e)):
   * when it was first sent, and the conversation and message it was first sent as.
   */
  readonly redelivered?: Redelivered;
  /**
   * Set by the channel alone on asha's message giving an agent the result of a call the user approved
   * (docs/plans/extension-modules.md R12 (d)): the agent's turn is framed from this field alone, never from the text.
   * A field, not a kind: an older CLI prints the message as any internal one.
   */
  readonly approved?: ApprovedCall;
  /**
   * Set by the channel alone on a delivery it re-sends to an agent its supervisor restarted (docs/plans/archive/patterns-phase-3.md
   * R12): which restart of the agent it follows. The agent frames the message with RESTART_LINE from this field alone.
   */
  readonly restarted?: { readonly attempt: number };
  /**
   * On an agent's output only, set by the channel from the agent's `ask_user` (docs/plans/archive/patterns-phase-3.md R24): the
   * output asks the user, and the conversation waits for their answer.
   */
  readonly asks?: true;
  /**
   * On a user's input to a topic, set by the channel (docs/plans/archive/patterns-phase-3.md R21): the topic it was posted to. It
   * was delivered to the members subscribed to it, `to` null, so each agent frames it as a message to everyone.
   */
  readonly topic?: string;
  /**
   * On a user's answer to an ask, set by the channel alone (docs/plans/archive/patterns-phase-3.md R25, R26): the ask it answers,
   * its id and text. The asking agent frames the message from this field alone, the answer first, then its question.
   */
  readonly answers?: { readonly ask: string; readonly text: string };
}

/** The result of an approved consequential call, as asha gives it to the agent that asked (R12 (d)). */
export interface ApprovedCall {
  readonly approval: string;
  readonly module: string;
  readonly tool: string;
  /** The RFC 8785 form of the arguments, as a string: what the user saw and approved. */
  readonly arguments: string;
  readonly outcome: { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly reason: string };
}

/** When a resumed agent's saved state was saved, and the handle it had then (docs/plans/archive/agent-persistence.md R8). */
export interface ResumedFrom {
  readonly savedAt: string;
  readonly previousHandle: string;
}

/** A re-sent input's origin (R9 (e)). */
interface Redelivered {
  readonly savedAt: string;
  readonly originalConversation: string;
  readonly originalMessage: string;
}

/** An agent's status about itself rather than a conversation, e.g. "Hi". */
export interface PresenceMessage extends MessageBase {
  readonly kind: 'status';
  readonly conversation: null;
  /**
   * Set by the harness alone: the agent is down — online, it went offline without a stop being begun, its container
   * exited or its channel stream closed (AGENT_FAILURE_STATUS, docs/plans/demo-scene-refresh.md R6) — or its restart
   * is under way, failed, or reached its limit (restartingStatus, restartFailedStatus, restartLimitStatus, R16).
   */
  readonly failure?: true;
}

/** The text of the status the harness posts for an agent that went offline without being stopped (demo-scene-refresh R6, R7). */
export const AGENT_FAILURE_STATUS = 'system failure — offline';

/** The launcher's status as its launch of an agent from `recipe` begins (demo-scene-refresh R14). */
export function launchingStatus(recipe: string): string {
  return `launching a new ${recipe} agent`;
}

/** The launcher's status when its launch of an agent from `recipe` failed, with the launch's reason (R14). */
export function launchFailedStatus(recipe: string, reason: string): string {
  return `could not launch a ${recipe} agent: ${reason}`;
}

/** The harness's status for an agent whose restart begins (demo-scene-refresh R16): which of its allowed restarts. */
export function restartingStatus(attempt: number, max: number, withinMs: number): string {
  return `restarting (${String(attempt)} of ${String(max)} within ${String(Math.round(withinMs / 1_000))} s)`;
}

/** The harness's status for an agent whose restart did not come online (R16), and why. */
export function restartFailedStatus(attempt: number, why: string): string {
  return `restart ${String(attempt)} failed: ${why}`;
}

/** The harness's status for an agent that went down once more than its restarts allow (R16): it is taken off. */
export function restartLimitStatus(restarts: number, withinMs: number): string {
  return `restart limit reached (${String(restarts)} within ${String(Math.round(withinMs / 1_000))} s): removed`;
}

/**
 * The harness's status for an agent taken off because the message it held was sent again as many times as its restarts
 * allow (R16; the code review's round 3): the other limit, whatever the window holds.
 */
export function restartResentLimitStatus(times: number): string {
  return `restart limit reached (the message it held sent again ${String(times)} times): removed`;
}

/** The harness's status for a restarted agent sent again what it held when it went down (R16). */
export function resentStatus(count: number): string {
  return count === 1 ? 'sent again the message it held' : `sent again the ${String(count)} messages it held`;
}

/** Whether a status's text is one the harness posts for an agent (R6, R14, R16), which no agent may post itself. */
export function isHarnessStatus(text: string): boolean {
  return (
    text === AGENT_FAILURE_STATUS ||
    text.startsWith('launching a new ') ||
    text.startsWith('could not launch a ') ||
    text.startsWith('restarting (') ||
    /^restart \d+ failed: /.test(text) ||
    text.startsWith('restart limit reached (') ||
    text.startsWith('sent again the ')
  );
}

/** Any message on a channel: one in a conversation, or an agent's own presence status outside one. */
export type ChannelMessage = ConversationMessage | PresenceMessage;

/**
 * One message delivered to one agent. The agent is *working* until it acks the
 * delivery; the SDK acks automatically once its handler returns.
 */
export interface Delivery {
  readonly deliveryId: string;
  readonly message: ConversationMessage;
  /**
   * W3C trace context naming the daemon's `asha.delivery` span for this
   * delivery: `00-<traceIdFor(conversation)>-<span id>-01`. The agent's
   * `delivery` span is its child.
   */
  readonly traceparent: string;
}

/**
 * What the harness sends on an agent's channel stream. `welcome` comes first:
 * the agent asked to be called by a base name (`hewo`), and the channel made
 * it unique (`hewo-1`) — that handle is how others address it. `tools` names
 * the tools its recipe selects (common and image tools, docs/plans/archive/agent-tools.md
 * R1): the agent offers exactly those, after the channel tools. `prompt` is its
 * recipe's system prompt, its role text (docs/plans/archive/collaborating-agents.md R1):
 * no image carries one. `guidance` is its recipe's full-text documents, in the
 * recipe's order, as the recipe folder holds them at launch (R2): the agent puts
 * them in its system prompt on every turn. All travel here, never in the
 * container's environment.
 */
/** A team space mounted in an agent's container, as its welcome names it (docs/plans/model-training-team.md R29). */
export interface WelcomeSpace {
  readonly name: string;
  readonly bytes: number;
  readonly entries: number;
}

export type AgentStreamEvent =
  | {
      readonly type: 'welcome';
      readonly handle: string;
      readonly channel: string;
      /**
       * The daemon's run id (docs/plans/film-crew.md R4a): 8 hex characters drawn at each daemon start, the one its
       * `daemon.started` line and every transcript line carry. An agent that keeps a record across a restart tells by it
       * whether the daemon that wrote the record is the one it now runs under.
       */
      readonly run: string;
      readonly tools: readonly string[];
      readonly prompt: string;
      readonly guidance: readonly GuidanceDocument[];
      /**
       * Present only for a persisted agent (docs/plans/archive/agent-persistence.md R10): what its recipe persists. Such an
       * agent acks a delivery only once the background work the delivery started has settled.
       */
      readonly persist?: readonly AgentAsset[];
      /** Present only when the agent resumed saved state (R8): when it was saved, and the handle it had then. */
      readonly resumed?: ResumedFrom;
      /**
       * The module tools its recipe grants (docs/plans/extension-modules.md R10), in the recipe's `modules` order: each
       * one's wire name, description, argument schema and bound; [] for none. The agent offers them after its selected
       * tools and runs each through the module-call route. An older SDK ignores the field.
       */
      readonly modules?: readonly ModuleToolOffer[];
      /**
       * Present only for a recipe with a launch grant (docs/plans/archive/patterns-phase-3.md R29): the recipes it may launch and
       * how many per conversation. The agent offers `launch_agent` after its selected tools.
       */
      readonly launch?: LaunchGrant;
      /** Present only for a recipe that names `nestedCalls: true` (R33): its call turns may consult other agents first. */
      readonly nestedCalls?: true;
      /**
       * Present only for a recipe that names `singleConsult: true` (docs/plans/nonneural-3d-modeler.md R15a): its consult
       * takes one member per call — the schema says so, and a call naming more is refused, a correction.
       */
      readonly singleConsult?: true;
      /**
       * Present only for a recipe that names `answerSchema` (docs/plans/image-generation.md R34): its reply tool takes
       * these fields in place of `text`, and the SDK writes them as one `KEY: value` line each.
       */
      readonly answerSchema?: AnswerSchema;
      /**
       * Present only for a recipe that names `noPass: true` (docs/plans/archive/agent-calls.md R4 as amended 2026-10-31):
       * its call turns offer no `pass` and their frame says a consult to it is always its answer — a one-shot step
       * member (the 3D-modeler team's spec writer and geometry modeler) that must answer, never pass.
       */
      readonly noPass?: true;
      /**
       * Present only for a recipe that names `maxTokens` (docs/plans/nonneural-3d-modeler.md R26(e)): the most tokens
       * one of its model calls may ask for, up to RECIPE_MAX_TOKENS_LIMIT; absent, DEFAULT_MAX_TOKENS.
       */
      readonly maxTokens?: number;
      /**
       * Present only for a recipe that names `chatTimeoutMs` (docs/plans/archive/coding-agent.md R4): the bound on one whole
       * model call, RECIPE_CHAT_TIMEOUT_MIN_MS to AGENT_CHAT_TIMEOUT_MS, which the agent's SDK takes in place of its own.
       */
      readonly chatTimeoutMs?: number;
      /**
       * The `serve.contextSize` of the agent's chat model, the chosen rung's for a ladder (coding-agent R4); present for
       * every agent whose chat model is a catalogue entry, absent for a provider's model.
       */
      readonly contextSize?: number;
      /**
       * Present only for an agent whose image declares `loopTools` (docs/plans/archive/coding-agent.md R4): the two silence
       * bounds the gateway uses for its chat model, to the first chunk and between chunks — the entry's own
       * (model-builds R25), else CHAT_QUEUE_BOUND_MS and CHAT_IDLE_BOUND_MS.
       */
      readonly firstChunkBoundMs?: number;
      readonly idleBoundMs?: number;
      /** Present only for a recipe that names `folderTask` (docs/plans/archive/coding-agent.md R14): its task's bounds. */
      readonly folderTask?: FolderTask;
      /**
       * Present only for a recipe that names `memberTask` (docs/plans/coding-team.md R34): a coding team member's
       * session bounds, `folderTask`'s four keys.
       */
      readonly memberTask?: FolderTask;
      /**
       * Its channel file space's bounds as it joins (docs/plans/film-crew.md R32): its file tools enforce the bytes and
       * entries, and its post with files is bounded at `returnMs` + RETURN_MARGIN_MS. Absent from an older daemon: the
       * defaults (DEFAULT_SPACE_BOUNDS).
       */
      readonly bounds?: SpaceBounds;
      /**
       * Present only for a member of its team's private spaces (docs/plans/model-training-team.md R29): each space
       * mounted in its container at `/spaces/<name>`, with the bytes and entries its file tools hold it within.
       */
      readonly spaces?: readonly WelcomeSpace[];
      /**
       * Present only for a member launched with a team whose team.json declares `notes` (docs/plans/archive/team-notes.md R12):
       * each declared kind, its scope, and whether this member may write it.
       */
      readonly notes?: WelcomeNotes;
    }
  | { readonly type: 'delivery'; readonly delivery: Delivery }
  /** The channel file space's bounds after a `size` call raised them (R32): the latest replaces what the agent held. */
  | ({ readonly type: 'bounds' } & SpaceBounds)
  | { readonly type: 'heartbeat' };

/**
 * A channel file space's bounds as everything outside the daemon is told them (docs/plans/film-crew.md R32): its bytes
 * and entries, the largest file a reply may return, and the daemon's bound on answering a return. In `welcome` and each
 * `bounds` event of an agent's stream, and in `space_ready`; their defaults and arithmetic are in allowance.ts.
 */
export interface SpaceBounds {
  readonly bytes: number;
  readonly entries: number;
  readonly fileBytes: number;
  readonly returnMs: number;
}

/** A recipe's launch grant (docs/plans/archive/patterns-phase-3.md R29): recipe ids in its team's folder, and a cap per conversation. */
export interface LaunchGrant {
  /** 1 to LAUNCH_MAX_RECIPES distinct ids, each a recipe file `<id>.json` in the granting recipe's team folder. */
  readonly recipes: readonly string[];
  /** 1 to LAUNCH_MAX_PER_CONVERSATION: how many agents the holder may launch for one conversation. */
  readonly maxPerConversation: number;
}

/** A launch grant's bounds (R29). */
export const LAUNCH_MAX_RECIPES = 3;
export const LAUNCH_MAX_PER_CONVERSATION = 3;
/** The most a launchable recipe's `startupTimeoutMs` may be (R29): the launch lies inside one turn's tool round. */
export const LAUNCHED_STARTUP_MAX_MS = 30_000;
/** The SDK's bound on `launch_agent` (R30): over LAUNCHED_STARTUP_MAX_MS, so the daemon's own answer comes first. */
export const LAUNCH_AGENT_TIMEOUT_MS = 35_000;

/** `POST /agent/v1/agents` (R30): the delivery the caller holds, and the recipe to launch. */
export interface AgentLaunchRequest {
  readonly delivery: string;
  readonly recipe: string;
}

/** Its 200: the launched agent's handle, once it is online. */
export interface AgentLaunchResponse {
  readonly handle: string;
}

/**
 * Its 409 reasons (R30); 503 is `stopping`. `licences_not_agreed`: the launch would use a model licence or pack notice
 * the user has not agreed to (docs/plans/licence-agreement.md R3), which only a launch from the portal or a terminal asks.
 */
export const LAUNCH_REFUSAL_REASONS = [
  'not_holding_delivery',
  'not_granted',
  'launch_cap',
  'launch_failed',
  'licences_not_agreed',
] as const;
export type LaunchRefusalReason = (typeof LAUNCH_REFUSAL_REASONS)[number];

/** One granted module tool, as the welcome carries it (extension-modules R10). */
export interface ModuleToolOffer {
  /** `<module>__<tool>`. */
  readonly name: string;
  readonly description: string;
  /** Its arguments as JSON Schema (the ToolParameters subset). */
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly timeoutMs: number;
  /** A pack command's ladder, with what fits this launch (docs/plans/image-generation.md R4); absent without one. */
  readonly ladder?: OfferedLadder;
}

/**
 * One rung as an agent is offered it (image-generation R4): the manifest's, whether this launch can hold it, and its
 * time on this host when it has one (R26), read at the launch.
 */
interface OfferedRung {
  readonly value: string;
  readonly peakGiB: number;
  /** The M3 Ultra studio's resident call, whole seconds: the benchmark that compares rungs, never this host's time. */
  readonly benchmarkSeconds: number;
  /** The median of this host's last (up to 5) ok calls of the rung, whole seconds; absent until one has ended ok here. */
  readonly hostSeconds?: number;
  /** How many of this host's calls `hostSeconds` is the median of, 1 to 5; absent with it. */
  readonly hostRuns?: number;
  readonly steps: number;
  readonly summary: string;
  /** `peakGiB ≤ budgetGiB`, and (a `host` environment's) its models are in this machine's cache (R6). */
  readonly fits: boolean;
  /**
   * docs/plans/archive/resource-scheduler.md R11: a `host` environment's rung, `peakGiB` within the ladder's `freeGiB` plus what
   * its environment's holder already is at launch; a `container` environment's, `fits` (its memory is inside colima's
   * allocation, already counted). Always set by the daemon; optional so a consumer's fixture predating R11 still types.
   */
  readonly fitsNow?: boolean;
}

/**
 * A command's ladder as offered (image-generation R4): the argument that names a rung, the default, the memory this
 * launch has for the command's environment — the machine's less the system's 4 GiB, colima's allocation and every
 * other resident of the launch, rounded down to one decimal; a `container` environment's `limits.memoryGiB` — and the
 * rungs, faster and smaller first.
 */
export interface OfferedLadder {
  readonly argument: string;
  readonly default: string;
  readonly budgetGiB: number;
  /**
   * docs/plans/archive/resource-scheduler.md R11: R2's memory free at launch, GiB, one decimal. Always set by the daemon;
   * optional so a consumer's fixture predating R11 still types.
   */
  readonly freeGiB?: number;
  readonly rungs: readonly OfferedRung[];
}

/** `POST /agent/v1/modules/call` (extension-modules R8): a granted tool's wire name and its arguments. */
export interface ModuleCallRequest {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** 200 to a module call (R8): its result, or a reason from TOOL_FAILURE_REASONS. */
export type ModuleCallResponse =
  | { readonly ok: true; readonly result: unknown }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

/** A full-text document of an agent's recipe: its path under /workspace, and its text (collaborating-agents R2). */
export interface GuidanceDocument {
  readonly path: string;
  readonly text: string;
}

/**
 * `POST /agent/v1/channel/messages`. `to` addresses one agent by handle; omit
 * it to post to everyone. `conversation` is required except on a `status`
 * message about the agent itself.
 */
export interface PostRequest {
  readonly conversation?: string;
  readonly kind: 'internal' | 'output' | 'status';
  readonly text: string;
  readonly to?: string;
  /**
   * An output's files (agent-files R12, `reply_with_files`): 1 to 10 paths, each `/channel/<name>` or
   * `/channel/upload-<16 hex>/<name>`. A refusal is 409 `{error, reason: 'file_refused', file, rule}`, nothing posted.
   */
  readonly files?: readonly string[];
  /**
   * An output that asks the user (docs/plans/archive/patterns-phase-3.md R23, R24): `ask_user`'s. The conversation then waits for
   * the user's answer; a second ask while one waits is refused 409 `{reason: 'ask_open'}`, nothing posted.
   */
  readonly asks?: true;
}

/** `POST /agent/v1/channel/ack`. */
export interface AckRequest {
  readonly deliveryId: string;
}

/**
 * `POST /agent/v1/channel/resume` (docs/plans/film-crew.md R29a): the entry member of a team whose `team.json`
 * declares `resume`, in a conversation in which it holds a delivery, says whether a relaunch resumes it. 200 `{ok}`;
 * anything else is refused 400 naming the rule.
 */
export interface ResumeRequest {
  readonly conversation: string;
  readonly resume: boolean;
}

// ---------------------------------------------------------------- model calls

/**
 * The role of one message of a chat call, as the OpenAI-shaped chat completion API names it.
 *
 * @public — part of the HTTP API's wire, for its clients (docs/architecture/index.md), though no harness code names it.
 */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * One turn of a chat. An assistant turn may carry the tool calls the model
 * made; a `tool` turn is the result of one of them, matched by its id.
 */
export type ChatMessage =
  | { readonly role: 'system' | 'user'; readonly content: string }
  | { readonly role: 'assistant'; readonly content: string; readonly toolCalls?: readonly ToolCall[] }
  | { readonly role: 'tool'; readonly toolCallId: string; readonly content: string };

/** A function the model may call, in the OpenAI tool shape. */
/**
 * A reply's named fields (docs/plans/image-generation.md R34): one object variant per shape the answer may take, every
 * property a string, as a tool's JSON Schema parameters. The model's server turns it into its forced call's grammar.
 */
export interface AnswerSchema {
  readonly type: 'object';
  readonly anyOf: readonly {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, { readonly type: 'string' } & Readonly<Record<string, unknown>>>>;
    readonly required: readonly string[];
  }[];
}

/** What is wrong with a value as an AnswerSchema, or undefined when it is one. */
export function answerSchemaProblem(value: unknown): string | undefined {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObject(value) || value['type'] !== 'object' || !Array.isArray(value['anyOf']) || value['anyOf'].length === 0)
    return 'must be {type: "object", anyOf: [at least one variant]}';
  for (const [at, variant] of (value['anyOf'] as unknown[]).entries()) {
    const name = `variant ${String(at + 1)}`;
    if (!isObject(variant) || variant['type'] !== 'object' || !isObject(variant['properties']))
      return `${name} must be {type: "object", properties, required}`;
    const fields = Object.entries(variant['properties']);
    const notString = fields.find(([, field]) => !isObject(field) || field['type'] !== 'string');
    if (fields.length === 0) return `${name} has no properties`;
    if (notString !== undefined) return `${name}'s ${notString[0]} is not a string`;
    const { properties, required } = variant;
    if (!Array.isArray(required) || !required.every((r) => typeof r === 'string' && Object.hasOwn(properties, r)))
      return `${name}'s required must list its properties`;
  }
  return undefined;
}

export interface ToolDefinition {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    /** JSON Schema for the arguments object. */
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

/** A call the model chose to make. `arguments` is the parsed JSON object. */
export interface ToolCall {
  /** The model's id for the call; a `tool` message answers it by this id. */
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** An agent's chat call (`POST /agent/v1/model/chat`): its messages, its token budget, and the tools the model may call. */
export interface ChatRequest {
  readonly messages: readonly ChatMessage[];
  /** Upper bound on generated tokens. Required: an agent states its budget. */
  readonly maxTokens: number;
  /** Functions the model may call instead of, or as well as, answering. */
  readonly tools?: readonly ToolDefinition[];
  /**
   * Make the model answer with at least one tool call (never plain text).
   * Omitted or false: it may answer either way. Requires `tools`.
   */
  readonly requireToolCall?: boolean;
  /**
   * The channel files to show the model with this call (docs/plans/nonneural-3d-modeler.md R10), from `look_at`: 1 to 12
   * `/channel/…` paths. The agent never sends image bytes; the gateway reads them from the channel space.
   */
  readonly images?: readonly string[];
  /**
   * The channel WAV files to let the model hear with this call (docs/plans/film-crew.md R35), from `listen_to`: 1 to 4
   * `/channel/…` paths. The agent never sends sound bytes; the gateway reads them from the channel space.
   */
  readonly audio?: readonly string[];
  /**
   * A run model's name, `job <id>/<path>` (docs/plans/model-training-team.md R33, R37): a measurement call to it, taken
   * on `/agent/v1/model/chat` alone and from its pack's `runModels` member alone, with `messages`, `maxTokens` and
   * `tools` and no other field. Absent: the recipe's own model.
   */
  readonly model?: string;
}

/**
 * Expected failures of a model call are data, not exceptions (PRINCIPLES §11),
 * drawn from this small stable set.
 */
export const MODEL_FAILURE_REASONS = [
  'timeout', // the model server did not answer within the bound
  'unavailable', // the model server could not be reached
  'upstream_error', // the model server answered non-2xx
  'bad_response', // the model server answered 2xx with an unusable body
  'truncated', // a required tool call never came: the output reached the token limit first
  // docs/plans/extension-modules.md R18b, R19: a metered provider's call refused before the vendor is called.
  'budget_exceeded', // the call's reservation would pass a cap
  'budget_meter_unavailable', // metering.json does not parse: never a reset to zero
  // docs/plans/nonneural-3d-modeler.md R10: a request with images for a model whose catalogue entry pins no mmproj.
  'images_unsupported', // the model cannot see images
  // docs/plans/film-crew.md R35: a request with sound for a model whose catalogue entry has no serve.audio.
  'audio_unsupported', // the model cannot hear
  'invalid_arguments', // an image or a sound over its byte bound, of the wrong format, too long, or a link
  // docs/plans/archive/resource-scheduler.md R10: the model was not served and the scheduler refused its start.
  'insufficient_resources', // the memory free cannot hold the model's server: R7's detail says why
] as const;

/** One of MODEL_FAILURE_REASONS: why a model call failed. */
export type ModelFailureReason = (typeof MODEL_FAILURE_REASONS)[number];

/**
 * `POST /agent/v1/model/embed`: texts to vectors, with the recipe's
 * embedding model. A `query` is written the way the model wants a search
 * query (its catalogue `queryTemplate`); a `document` is sent as it is.
 */
export interface EmbedRequest {
  readonly texts: readonly string[];
  readonly purpose: 'query' | 'document';
}

/** The answer to an embed call: one vector a text, or the model's failure and its reason. */
export type EmbedResponse =
  | { readonly ok: true; readonly vectors: readonly (readonly number[])[] }
  | { readonly ok: false; readonly reason: ModelFailureReason; readonly detail: string };

/** The answer to a chat call: the reply's text and tool calls, or the model's failure and its reason. */
export type ChatResponse =
  | {
      readonly ok: true;
      readonly text: string;
      readonly toolCalls: readonly ToolCall[];
      /**
       * A measurement call's answer (docs/plans/model-training-team.md R37): the server's own finish reason, the
       * stream's token counts and the server start that answered. `text` is then the reply's whole content, unparsed,
       * and `toolCalls` empty. Absent for every other call.
       */
      readonly measurement?: RunModelMeasurement;
    }
  | { readonly ok: false; readonly reason: ModelFailureReason; readonly detail: string };

/** What a measurement call's answer says of its reading (docs/plans/model-training-team.md R37). */
interface RunModelMeasurement {
  readonly finishReason: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly server: number;
}

// ------------------------------------------------------------ conversations

/**
 * `POST /v1/agents`: start a new instance of a recipe's agent on a channel, or every member of a team
 * (teams/<team>/team.json, docs/plans/archive/collaborating-agents.md R5) — exactly one of `recipe` and `team`.
 *
 * @public — part of the HTTP API's wire, for its clients (docs/architecture/index.md), though no harness code names it.
 */
export type LaunchRequest = (
  { readonly channel: string; readonly recipe: string } | { readonly channel: string; readonly team: string }
) & {
  /**
   * Follow the conversations of the users' messages the launch re-sends after a restart (docs/plans/archive/agent-persistence.md
   * R9 (i)). Sent only to a daemon of the CLI's own build: an older daemon's closed body refuses the key.
   */
  readonly followResent?: true;
  /**
   * The rung each named model ladder takes (docs/plans/model-ladder.md R9): ladder id to catalogue id, from `rung=`
   * on the command line; the portal sends none. A daemon of an older build refuses the key (its closed body: 400).
   */
  readonly rungs?: LaunchRungs;
};

/** A launch's `rungs` (model-ladder R9): ladder id to the catalogue id of the rung it takes. */
export type LaunchRungs = Readonly<Record<string, string>>;

/** The ids a `rungs` key and value hold: a ladder's id and a catalogue id. */
const RUNG_ID = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * Why a body's `rungs` is not R9's (a closed check shared by the CLI's `rung=` and the daemon's bodies): undefined
 * when it is a non-empty object of ladder ids to catalogue ids.
 */
export function rungsProblem(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
    return 'rungs must be an object of ladder ids to models';
  const entries = Object.entries(raw);
  if (entries.length === 0) return 'rungs must name at least one ladder when given';
  const bad = entries.find(([k, v]) => !RUNG_ID.test(k) || typeof v !== 'string' || !RUNG_ID.test(v));
  return bad === undefined ? undefined : `rungs.${bad[0]} must be a catalogue id of ladder ${bad[0]}`;
}

/**
 * `POST /v1/channel/stop`'s body (docs/plans/archive/portal-demo-stop.md R1); `source` says who asked, for the log (R2).
 *
 * @public — part of the HTTP API's wire, for its clients (docs/architecture/index.md), though no harness code names it.
 */
export interface ChannelStopRequest {
  readonly channel: string;
  readonly source: 'portal' | 'cli';
}

/**
 * One event of the SSE stream `POST /v1/channel/stop` answers with (docs/plans/archive/portal-demo-stop.md R1): `stopping`
 * with the handles to stop; one `agent_stopped` per agent as it is gone; one `model_server_stopped` per model server
 * then stopped because no agent needs it (R3); then exactly one of `stopped` or `error`. The daemon's heartbeat
 * comment, every 10,000 ms, keeps a reader's idle bound from firing through a stop of any length: up to about 2,235 s
 * since film-crew decision 86 raised an agent's stop grace (about 70 s until then; R2).
 */
export type ChannelStopEvent =
  | { readonly type: 'stopping'; readonly channel: string; readonly handles: readonly string[] }
  | { readonly type: 'agent_stopped'; readonly handle: string }
  | { readonly type: 'model_server_stopped'; readonly model: string }
  | {
      readonly type: 'stopped';
      readonly channel: string;
      readonly handles: readonly string[];
      readonly modelServers: readonly string[];
    }
  | { readonly type: 'error'; readonly reason: 'channel_stop_failed'; readonly detail: string };

/**
 * One event of the SSE stream `POST /v1/agents` responds with (docs/plans/archive/model-streaming.md R5). A recipe's launch
 * ends after `launched` or `error`; a team's streams `member`, that member's phases and `launched` for each member
 * in team.json's order, and ends after `team_launched` or `error`. With `followResent` (agent-persistence R9 (i)),
 * a launch that re-sends users' messages then streams, for each re-sent conversation in the order they start,
 * `resending`, the conversation's events, and `settled`, and ends once every one has settled.
 */
export type LaunchEvent =
  | { readonly type: 'phase'; readonly phase: OnlinePhase; readonly detail: string }
  /** The new agent's own announcement on the channel; `resumed` when it resumed saved state (agent-persistence R8). */
  | { readonly type: 'announced'; readonly message: ChannelMessage; readonly resumed?: ResumedFrom }
  /** A team's member about to be launched: its name in team.json and its recipe's id. */
  | { readonly type: 'member'; readonly name: string; readonly recipe: string }
  /**
   * `exposesFiles`: the agent is cloud-granted and the channel's file space holds a file (agent-files R7): the CLI
   * warns that the files may leave this machine. An older CLI ignores the field.
   */
  | { readonly type: 'launched'; readonly agent: AgentSummary; readonly exposesFiles?: true }
  /** Every member of the team is online. */
  | { readonly type: 'team_launched'; readonly team: string; readonly agents: readonly AgentSummary[] }
  /** A user's message from before the restart is being re-sent, in this conversation (R9 (h), (i)). */
  | { readonly type: 'resending'; readonly conversation: string; readonly savedAt: string }
  | { readonly type: 'message'; readonly message: ConversationMessage; readonly working: readonly string[] }
  | { readonly type: 'status'; readonly conversation: string; readonly working: readonly string[] }
  | {
      readonly type: 'agent_left';
      readonly conversation: string;
      readonly agent: string;
      readonly detail: string;
      readonly working: readonly string[];
    }
  | ModelDeltaEvent
  | ModelDoneEvent
  /** A re-sent conversation has settled: nobody works on it, and its asker has a reply (`Channel.whenSettled`). */
  | { readonly type: 'settled'; readonly conversation: string }
  | { readonly type: 'error'; readonly reason: ConversationErrorReason; readonly detail: string }
  | LicencesNotAgreedEvent;

/** An online agent, as other agents see it: its handle, and what its recipe says it does. */
export interface AgentInfo {
  readonly handle: string;
  readonly recipe: string;
  readonly description: string;
}

/** `GET /agent/v1/channel/agents`: the other online agents on the caller's channel. */
export interface RosterResponse {
  readonly agents: readonly AgentInfo[];
}

/**
 * `POST /v1/conversations`: optionally bring a recipe's agent online on the
 * channel, then post the user's message there — to everyone, or to one agent.
 */
export interface ConversationRequest {
  /** The asking user's ID; omitted, the harness assigns one that isn't online. */
  readonly user?: string;
  readonly channel: string;
  /** Bring this recipe's agent online on the channel first (reusing one already online). */
  readonly recipe?: string;
  /** Address one agent by handle. */
  readonly to?: string;
  readonly message: string;
  /** An upload's id (agent-files R3a): the files it copied into the channel's space are attached to this message. */
  readonly attachments?: string;
  /** A topic (docs/plans/archive/patterns-phase-3.md R21), never with `to`: the message reaches the members subscribed to it. */
  readonly topic?: string;
  /**
   * The conversation this message answers (R25): it waits for this user's answer to an agent's ask. With it the body
   * holds `channel`, `user` and `message` and no other key.
   */
  readonly conversation?: string;
  /**
   * The conversation's budget (docs/plans/archive/patterns-phase-3.md R15): at least one of its agent posts, 1–BUDGET_POSTS_MAX,
   * and its model tokens, 1–BUDGET_TOKENS_MAX. Absent: 32 posts and no tokens budget. A daemon of an older build refuses
   * the key (its closed body: 400).
   */
  readonly budget?: ConversationBudgetRequest;
  /**
   * The rung each named model ladder takes (docs/plans/model-ladder.md R9): ladder id to catalogue id, from `rung=`
   * on the command line; the portal sends none. A daemon of an older build refuses the key (its closed body: 400).
   */
  readonly rungs?: LaunchRungs;
}

/** A message's budget (R15): a closed object, at least one key. */
export interface ConversationBudgetRequest {
  readonly posts?: number;
  readonly tokens?: number;
}

/** A message's posts budget at most (R15): the daemon's default, the most a conversation ever has. */
export const BUDGET_POSTS_MAX = 32;
/** A message's tokens budget at most (R15). */
export const BUDGET_TOKENS_MAX = 1_000_000;

/**
 * A message's budget from the text the user typed (R15) — the CLI's `posts=` and `tokens=`, the portal's fields — each
 * a whole number in its range with no sign or leading zero; undefined for neither; an error string naming the first
 * that is not one.
 */
export function budgetOfText(values: {
  readonly posts?: string;
  readonly tokens?: string;
}): ConversationBudgetRequest | string | undefined {
  const budget: { posts?: number; tokens?: number } = {};
  // One `problem`, and the one `return` at the end: not a `return` of a different literal shape (string, undefined,
  // object) at each failure (sonarjs/function-return-type).
  let problem: string | undefined;
  for (const key of ['posts', 'tokens'] as const) {
    if (problem !== undefined) break;
    const value = values[key];
    if (value === undefined) continue;
    const most = key === 'posts' ? BUDGET_POSTS_MAX : BUDGET_TOKENS_MAX;
    if (!/^[1-9]\d{0,6}$/.test(value) || Number(value) > most)
      problem = `${key}= is a whole number from 1 to ${most.toLocaleString('en-US')}, not ${value}`;
    else budget[key] = Number(value);
  }
  return problem ?? (Object.keys(budget).length === 0 ? undefined : budget);
}

/** What is wrong with a budget as a request carries it (R15), or undefined: the server and the CLI give the same. */
export function budgetProblem(value: unknown): string | undefined {
  const rule = `budget is {"posts": <1–${String(BUDGET_POSTS_MAX)}>, "tokens": <1–${String(BUDGET_TOKENS_MAX)}>}, each a whole number, at least one of them`;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return rule;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.some((k) => k !== 'posts' && k !== 'tokens')) return rule;
  const { posts, tokens } = value as { posts?: unknown; tokens?: unknown };
  const whole = (v: unknown, most: number): boolean =>
    typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= most;
  if (posts !== undefined && !whole(posts, BUDGET_POSTS_MAX)) return rule;
  if (tokens !== undefined && !whole(tokens, BUDGET_TOKENS_MAX)) return rule;
  return undefined;
}

/**
 * `POST /v1/channel/space` (agent-files R3a): make the channel's file space ready, bringing `recipe`'s image if needed.
 *
 * @public — part of the HTTP API's wire, for its clients (docs/architecture/index.md), though no harness code names it.
 */
export interface SpaceRequest {
  readonly channel: string;
  readonly recipe?: string;
  /**
   * The rung each named model ladder takes (docs/plans/model-ladder.md R9): ladder id to catalogue id, from `rung=`
   * on the command line; the portal sends none. A daemon of an older build refuses the key (its closed body: 400).
   */
  readonly rungs?: LaunchRungs;
}

/**
 * One event of the SSE stream `POST /v1/channel/space` answers (agent-files R3a): the steps of making the container
 * runtime and an image ready, then `space_ready` with the space's measured usage and the cloud-granted agents its
 * files may reach (R7), or `error`.
 */
export type SpaceEvent =
  | { readonly type: 'phase'; readonly phase: OnlinePhase; readonly detail: string }
  | {
      readonly type: 'space_ready';
      readonly channel: string;
      readonly bytes: number;
      readonly entries: number;
      readonly cloudAgents: readonly string[];
      /**
       * The space's own ceilings (docs/plans/film-crew.md R32), which an allowance raises: what a file is checked
       * against before it is uploaded. Absent from an older daemon: the defaults (DEFAULT_SPACE_BOUNDS).
       */
      readonly bounds?: SpaceBounds;
    }
  | { readonly type: 'error'; readonly reason: ConversationErrorReason; readonly detail: string }
  | LicencesNotAgreedEvent;

/** One file of an upload's manifest, the first line of its body (R3a). */
export interface UploadManifestEntry {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * 200 to `DELETE /v1/channel/files/<id>` (docs/plans/files-delete-rename.md R14): every returned id of the same file
 * that is now gone, and what became of its bytes — `removed` from the space, `kept` there because the file was written
 * again since, or `saved`: only the channel's saved state holds them, until the team's next launch and save.
 */
export interface FileDeleteResponse {
  readonly deleted: readonly string[];
  readonly bytes: 'removed' | 'kept' | 'saved';
}

/** 200 to an upload (R3a): its id, and where each file now lies. */
export interface UploadResponse {
  readonly upload: string;
  readonly files: readonly {
    readonly name: string;
    readonly path: string;
    readonly size: number;
    readonly sha256: string;
  }[];
}

/**
 * Why an upload was refused, each with its status (R3a): the manifest (`bad_manifest`), the body (`body_short`,
 * `body_long`, `body_stalled`, `sha256_mismatch`) or a file holding asha's own secret (`holds_asha_secret`), 400; the
 * channel has no file space (`no_space`), 409; the space's bound of entries or bytes (`space_entries`,
 * `space_bytes`), 413; too many uploads no message has used (`too_many_uploads`), 429; the lock's wait
 * (`space_busy`), the copy's bound (`copy_timeout`), or the daemon's or the channel's stop (`stopping`), 503; a
 * failed copy (`copy_failed`), a failed rollback (`rollback_failed`), or a measurement of the space that failed
 * (`measure_failed`), 500. A refusal met before the copy began copies nothing into the space; one met during the
 * copy rolls back what it copied, but in two cases the design keeps: after `rollback_failed` the folder stays until
 * the volume goes, and a copy killed by a stop (`stopping`) is not rolled back — the stop removes the volume (the
 * channel's removal, or the daemon's reclaim), and a persisted snapshot leaves the folder out.
 */
export const UPLOAD_REFUSALS = {
  bad_manifest: 400,
  body_short: 400,
  body_long: 400,
  body_stalled: 400,
  sha256_mismatch: 400,
  no_space: 409,
  space_entries: 413,
  space_bytes: 413,
  too_many_uploads: 429,
  space_busy: 503,
  copy_timeout: 503,
  stopping: 503,
  copy_failed: 500,
  rollback_failed: 500,
  measure_failed: 500,
  /** The file holds the running daemon's control credential or model-server key (docs/plans/archive/portal.md R8b). */
  holds_asha_secret: 400,
  /**
   * The channel is under an allowance and its file table holds its `returned` figure of records, none of which is
   * dropped (docs/plans/film-crew.md R32a): the production's next `size` call raises the figure.
   */
  returned_full: 413,
} as const;

/** One of UPLOAD_REFUSALS' keys: why an upload was refused. */
export type UploadRefusal = keyof typeof UPLOAD_REFUSALS;

/** The steps of bringing an agent online, in order. */
export type OnlinePhase =
  | 'container_runtime' // colima installed and running
  | 'modules' // the start's tree-module ensure, its lines while a launch waits for it (boot-module-ensure R2)
  | 'model_ladder' // a model ladder's rung chosen, printed with or without --verbose (docs/plans/model-ladder.md R7)
  | 'model' // model files present and verified in the cache
  | 'engine' // the model's llama.cpp build found, or built, on this machine (docs/plans/archive/model-builds.md R13)
  | 'model_server' // llama-server serving the model
  | 'image' // agent image current
  | 'restoring' // a persisted channel's files copied back in, `<i>/<n>` archives (docs/plans/film-crew.md R34)
  | 'kept_results' // a workspace team's records holding result.bundle, counted and sized, always printed (coding-team R21)
  | 'agent'; // an agent already online on the channel is reused

/** Why a conversation the CLI or the portal began ended in an error, each reason commented below. */
export type ConversationErrorReason =
  | 'bad_request' // the request itself is malformed
  | 'unknown_recipe' // no recipes/<name>.json
  | 'unknown_team' // no teams/<name>/team.json
  | 'unknown_image' // the recipe names an image with no images/<name>/Dockerfile
  | 'prerequisite' // a host tool is missing and cannot be installed
  | 'container_runtime' // colima or docker failed
  | 'model_fetch' // download or verification of model files failed
  | 'model_server' // the model server failed to start
  | 'engine' // the model's llama.cpp build could not be made ready, or failed its check (docs/plans/archive/model-builds.md R9)
  | 'image_build' // docker build failed
  | 'agent_start' // the agent did not connect to the channel in time
  | 'unknown_handle' // `to` names no agent on the channel
  | 'slow_reader' // the stream's reader fell more than SSE_MAX_UNWRITTEN_BYTES behind: the daemon ended that stream
  // docs/plans/archive/agent-persistence.md:
  | 'pending_full' // a persisted recipient's record of unsaved deliveries is full (R9 (a)): nothing was posted
  | 'identity_in_use' // a persisted launch's identity is already online, or being erased (R2, R16)
  | 'memory_egress_forbidden' // a cloud-granted launch onto a channel whose saved state held memory (R7)
  | 'state_image_mismatch' // saved state from another image (R12)
  | 'state_schema_changed' // saved state of another state schema (R12)
  | 'persist_mismatch' // a team whose persist differs from the online channel's (R14)
  | 'state_inside_git_tree' // ASHA_HOME/state is inside a git tree (R2)
  // docs/plans/archive/agent-files.md:
  | 'files_space_in_use' // a persisted team's saved files onto a channel whose space already holds entries (R15)
  // docs/plans/extension-modules.md (M10):
  | 'module_refused' // a launch's module grants, roots, bounds or approvals are refused, before any container starts (R18c, R25, R29, R30, R34)
  | 'module_unavailable' // a granted module could not be made ready: an old engine, a missing secret, its container (R6 (a), R7, R34)
  // docs/plans/archive/resource-scheduler.md R9: the memory free cannot hold what the launch would newly hold, or a model
  // server's start at the launch was refused; the detail is R7's.
  | 'insufficient_resources'
  // docs/plans/archive/patterns-phase-3.md — the harness ended the conversation (R18):
  | 'budget_exceeded' // it reached its post or token budget (R16, R17)
  | 'restart_limit' // an agent working on it exited more often than its recipe's restart allows (R13)
  | 'unknown_topic' // a message to a topic no online member of the channel subscribes to: nothing was posted (R22)
  | 'not_awaiting' // an answer to a conversation that is not waiting for this user's answer: nothing was posted (R25)
  | 'internal'; // a harness defect — a bug, not an expected failure

/**
 * One piece of a model's output as a call streams it (docs/plans/archive/model-streaming.md R4): `call` is the call's
 * `asha.chat` span id, `seq` counts from 0 per call. `thinking` is the model's reasoning, `text` its reply text,
 * `tool_args` a fragment of the raw JSON arguments of its tool call `index`, named `name`. The conversation comes
 * from the call's validated trace (R3), never from the agent.
 */
export type ModelDeltaEvent = {
  readonly type: 'model_delta';
  readonly handle: string;
  readonly conversation: string;
  readonly call: string;
  readonly seq: number;
  readonly text: string;
} & (
  { readonly part: 'thinking' | 'text' } | { readonly part: 'tool_args'; readonly index: number; readonly name: string }
);

/**
 * A model call begun (docs/plans/applications.md R125, the lead, 2026-12-06): once per call, before its first delta, to
 * the channel's watchers only. It says who called and the call's id, never a word of what the model writes, so a
 * watcher that is sent no piece of a call (the website's relay sends none of a consequential tool's arguments, web
 * cloud-connect-live-channels R29) still knows the call is running; its `model_done` follows whatever the outcome.
 */
export interface ModelStartEvent {
  readonly type: 'model_start';
  readonly handle: string;
  readonly conversation: string;
  readonly call: string;
  /**
   * The id of the model the call runs on (docs/plans/image-generation.md R45, the owner, 2026-12-06): the agent's chat
   * model's, or the run model a measurement call names. An id alone, never a word of the call's content, so the
   * website's relay carries it, and a page draws the call to the model the server named rather than guessing.
   */
  readonly model: string;
}

/** A model call's end, once per call and after its last delta (R4): `ok`, or why it failed; `model` as its start's. */
export interface ModelDoneEvent {
  readonly type: 'model_done';
  readonly handle: string;
  readonly conversation: string;
  readonly call: string;
  readonly outcome: 'ok' | ModelFailureReason;
  readonly model: string;
}

/** The most characters a tool call's `summary` holds (docs/plans/portal-agent-activity.md R4). */
export const TOOL_SUMMARY_MAX = 200;

/**
 * A module tool call or plugin command the daemon makes for an agent, begun (docs/plans/portal-agent-activity.md R3):
 * `call` (16 hex) pairs it with its `tool_done`; `summary` is a short, safe summary of its arguments (R4), empty for a
 * consequential call; `at` is when the daemon began it; `estimateSeconds`, a laddered command's only, is the chosen
 * rung's estimate on this host, the median of its last ok calls here (docs/plans/image-generation.md R25, R26), and
 * `firstRunHere` says, in its stead, that the rung has no time here yet — never the studio's benchmark. To the
 * conversation's watchers and the channel's, never to an agent, never logged.
 */
export interface ToolStartEvent {
  readonly type: 'tool_start';
  readonly handle: string;
  readonly conversation: string;
  readonly call: string;
  readonly module: string;
  readonly tool: string;
  readonly summary: string;
  readonly at: string;
  readonly estimateSeconds?: number;
  readonly firstRunHere?: true;
  /**
   * A laddered command's rung, the model the call runs on (docs/plans/image-generation.md R39, the owner, 2026-12-06):
   * the rung its ladder's argument names, whole, as the summary may cut it off; absent for a command with no ladder and
   * for a consequential call, whose arguments stay off the channel.
   */
  readonly rung?: string;
}

/**
 * A tool call's progress, between its `tool_start` and its `tool_done` (docs/plans/image-generation.md R25): its host
 * server's step line `<env> server: step <step>/<total> call <tag>`, at most one a second per call; `elapsedMs` is how
 * long the call had run when the line came, `at` when that was, and `leftMs` about how long it has left then — by the
 * steps' rate since the call's first step, or at that first step the rung's estimate's share of the steps left — absent
 * at the first step of a call with no estimate. Never after its `tool_done`; to the same watchers.
 */
export interface ToolProgressEvent {
  readonly type: 'tool_progress';
  readonly handle: string;
  readonly conversation: string;
  readonly call: string;
  readonly module: string;
  readonly tool: string;
  readonly step: number;
  readonly total: number;
  readonly elapsedMs: number;
  readonly leftMs?: number;
  readonly at: string;
}

/**
 * A tool call's end, once per `tool_start` (R3): `at` when it ended, `durationMs` how long it took, and `outcome` `ok`,
 * the failure's reason (at most 64 characters), or `internal` for a defect in the daemon.
 */
export interface ToolDoneEvent {
  readonly type: 'tool_done';
  readonly handle: string;
  readonly conversation: string;
  readonly call: string;
  readonly module: string;
  readonly tool: string;
  readonly at: string;
  readonly durationMs: number;
  readonly outcome: string;
}

/**
 * One event of the SSE stream `POST /v1/conversations` responds with (R5). After
 * `posted`, every `message` and `status` carries `working`: the agents with an
 * unacknowledged delivery in this conversation. The CLI closes the stream when
 * it has what it needs; the daemon ends it only on `error`.
 */
export type ConversationEvent =
  | { readonly type: 'phase'; readonly phase: OnlinePhase; readonly detail: string }
  /**
   * The agent brought online for this conversation, announcing itself on the channel; `resumed` when it resumed saved
   * state (agent-persistence R8); `exposesFiles` when it is cloud-granted and the channel's file space holds a file
   * (agent-files R7).
   */
  | {
      readonly type: 'announced';
      readonly message: ChannelMessage;
      readonly resumed?: ResumedFrom;
      readonly exposesFiles?: true;
    }
  | { readonly type: 'posted'; readonly message: ConversationMessage; readonly working: readonly string[] }
  | { readonly type: 'message'; readonly message: ConversationMessage; readonly working: readonly string[] }
  /** `conversation` since agent-persistence R9 (i): which conversation the working set is of. */
  | { readonly type: 'status'; readonly conversation: string; readonly working: readonly string[] }
  | {
      readonly type: 'agent_left';
      readonly conversation: string;
      readonly agent: string;
      readonly detail: string;
      readonly working: readonly string[];
    }
  | ModelDeltaEvent
  | ModelDoneEvent
  | ToolStartEvent
  | ToolProgressEvent
  | ToolDoneEvent
  | { readonly type: 'error'; readonly reason: ConversationErrorReason; readonly detail: string }
  | LicencesNotAgreedEvent;

/**
 * One event of the SSE stream `GET /v1/channel` responds with (R5): everything
 * that happens on the channel, across every conversation — the models' output
 * included — until the watcher hangs up, or the daemon ends it with `error`.
 */
export type WatchEvent =
  | { readonly type: 'watching'; readonly channel: string; readonly agents: readonly string[] }
  | { readonly type: 'message'; readonly message: ChannelMessage }
  | { readonly type: 'agent_joined'; readonly agent: string }
  | { readonly type: 'agent_left'; readonly agent: string; readonly detail: string }
  | ModelStartEvent
  | ModelDeltaEvent
  | ModelDoneEvent
  | ToolStartEvent
  | ToolProgressEvent
  | ToolDoneEvent
  | { readonly type: 'error'; readonly reason: ConversationErrorReason; readonly detail: string };

/**
 * One online agent, as `GET /v1/health`'s `agents` and the launch stream's `launched` and `team_launched` carry it
 * (LaunchEvent).
 */
export interface AgentSummary {
  readonly handle: string;
  readonly channel: string;
  readonly recipe: string;
  readonly image: string;
  /** The cloud modules and hosted models it may send data to (extension-modules R21); absent for none. */
  readonly cloud?: readonly string[];
}

/** How a user agreed to a licence agreement, as the client asserted it (docs/plans/licence-agreement.md R1). */
export const AGREEMENT_HOWS = ['portal', 'terminal', 'flag'] as const;
export type AgreementHow = (typeof AGREEMENT_HOWS)[number];

/** One model a licence agreement lists under its licence (R1): its catalogue id, its licence's source, and its fingerprint. */
export interface AgreementModel {
  readonly id: string;
  /** The `https:` URL of its licence file, or of its model card, at the pinned revision (the entry's `license.source`). */
  readonly source: string;
  /** The sha256 of its pinned licence file, or — a model that pins only its card — its revision (R1). */
  readonly fingerprint: string;
}

/** One licence of an agreement's lists (R1, R2): its id, and the models under it, by id. */
export interface AgreementLicence {
  readonly id: string;
  readonly models: readonly AgreementModel[];
}

/** One pack notice of an agreement's lists (R1, R2): the pack, its text in full, and the sha256 of the text. */
export interface AgreementNotice {
  readonly pack: string;
  readonly text: string;
  readonly fingerprint: string;
}

/** What a licence agreement shows (R2): the licences by id, each model under its licence by id, then the notices by pack. */
export interface AgreementLists {
  readonly licences: readonly AgreementLicence[];
  readonly notices: readonly AgreementNotice[];
}

/** A launch's agreement to ask (R3): its lists and `digest`, the sha256 of their RFC 8785 canonical JSON. */
export interface AgreementOffer extends AgreementLists {
  readonly digest: string;
}

/**
 * A launch refused because it would use a licence or notice the user has not agreed to (R3): on the launch, the
 * conversation and the space streams only — never a WatchEvent — carrying the agreement to ask.
 */
export interface LicencesNotAgreedEvent {
  readonly type: 'error';
  readonly reason: 'licences_not_agreed';
  readonly detail: string;
  readonly agreement: AgreementOffer;
}

/** `POST /v1/licences` (R4): how the user agreed, and the refusal's `agreement` sent back. */
export interface LicencesRequest {
  readonly how: AgreementHow;
  readonly agreement: AgreementOffer;
}

/** One yes, as the home's licence agreement records it (R1): when, how, by which harness, and exactly what it showed. */
export interface AgreementEntry extends AgreementLists {
  /** ISO 8601. */
  readonly agreedAt: string;
  readonly how: AgreementHow;
  readonly harnessVersion: string;
}

/** `ASHA_HOME/licence-agreement.json` (R1), and `POST /v1/licences`'s 200: every yes, oldest first. */
export interface LicenceAgreementFile {
  readonly agreements: readonly AgreementEntry[];
}

/**
 * `POST /v1/licences`'s 409 (R4): `agreement_changed` — the lists are stale, already agreed, or not every known item in
 * a home with none — with the lists to ask again; `agreement_invalid` — the home's file does not parse — with R1's line.
 */
export type LicencesConflict =
  | { readonly error: string; readonly reason: 'agreement_changed'; readonly agreement: AgreementOffer }
  | { readonly error: string; readonly reason: 'agreement_invalid' };

/** An enabled metered module's spend, in USD, UTC (extension-modules R21). */
interface ModuleSpend {
  readonly module: string;
  readonly day: number;
  readonly dayCap: number;
  readonly month: number;
  readonly monthCap: number;
}

/** The daemon's answer to `GET /v1/health`: its pid, version, build and start, the agents online and any metered spend. */
export interface HealthResponse {
  readonly ok: true;
  readonly pid: number;
  readonly version: string;
  /** Fingerprint of the compiled code the daemon runs (src/shared/build.ts); the CLI warns when its own differs. */
  readonly build: string;
  /** When the daemon started, ISO 8601. */
  readonly startedAt: string;
  readonly agents: readonly AgentSummary[];
  /** Each enabled metered module's spend (extension-modules R21); absent when none is enabled. */
  readonly spend?: readonly ModuleSpend[];
}

/**
 * The daemon's answer to `GET /v1/models-in-use`: every local model an agent needs now, launching, online or
 * stopping, by catalogue id in code-unit order; a model loaded and held by no agent is not among them.
 */
export interface ModelsInUseResponse {
  readonly models: readonly string[];
}

/** `POST /v1/stop`'s answer (docs/plans/archive/portal.md R14): the pid of the daemon that is about to stop. */
export interface StopResponse {
  readonly pid: number;
}

/** One online agent's telemetry (R10): counted from the daemon's own spans since it joined, never an agent's. */
export interface AgentTelemetry {
  readonly handle: string;
  readonly recipe: string;
  /** The team it was launched with; null for a recipe launched alone (docs/plans/archive/portal-scene-chat.md R7). */
  readonly team: string | null;
  /**
   * Its team's declared entry (docs/plans/team-default-recipient.md R2): a member's name, or `everyone`; null for a
   * recipe launched alone.
   */
  readonly teamEntry: string | null;
  /** It is its team's entry member (R2); false for a recipe launched alone and for an agent a member launched. */
  readonly entry: boolean;
  /** Its recipe's model, by catalogue id. */
  readonly model: string;
  /** `asha.delivery` spans recorded for it. */
  readonly deliveries: number;
  /** `asha.chat` and `asha.embed` spans recorded for it. */
  readonly modelCalls: number;
  /** The duration of its most recently ended model-call span, in ms; null before the first. */
  readonly lastModelCallMs: number | null;
  /** Its model calls in flight now. */
  readonly modelCallsInFlight: number;
  /** Its most recently ended daemon span with status `error`: which span, why, and when it ended; null for none. */
  readonly lastError: { readonly span: string; readonly reason: string; readonly at: string } | null;
}

/** `GET /v1/telemetry?channel=<name>` (R10): one entry per agent online on the channel, sorted by handle. */
export interface TelemetryResponse {
  readonly channel: string;
  readonly agents: readonly AgentTelemetry[];
}

/** A recipe or team that does not parse (portal-scene-chat R13): its id, and why, with paths relative to the daemon's root. */
export interface DefinitionProblem {
  readonly id: string;
  readonly problem: string;
}

/** A recipe the daemon can launch alone (R13). */
export interface CatalogRecipe {
  readonly id: string;
  readonly description: string;
  /** Its catalogue model; null when it names a model ladder (docs/plans/model-ladder.md R12). */
  readonly model: string | null;
  /** The model ladder it names; null when it names a model (R12). */
  readonly modelLadder: string | null;
}

/** A team the daemon can launch (R13): its members in the team file's order. */
export interface CatalogTeam {
  readonly id: string;
  readonly description: string;
  readonly members: readonly { readonly name: string; readonly recipe: string; readonly description: string }[];
}

/** `GET /v1/definitions` (R13): recipes and teams, each sorted by id, test fixtures (`suite-*`) left out. */
export interface DefinitionsResponse {
  readonly recipes: readonly (CatalogRecipe | DefinitionProblem)[];
  readonly teams: readonly (CatalogTeam | DefinitionProblem)[];
}

/** One scenario of a pattern demo (R16): each message command as the request the CLI would send for it. */
export interface DemoScenario {
  readonly id: string;
  /** `conversation: "@previous"` stands for the previous step's conversation, filled in by the page (R17). */
  readonly steps: readonly ConversationRequest[];
}

/** What every listed demo holds (R16). */
interface DemoBase {
  readonly pattern: string;
  readonly title: string;
  readonly page: string;
  readonly team: string;
  readonly boundMs: number;
  /** The first `pNN-<k>` — `dNN-<k>` for a product-team demo's page (3d-modeler R21) — naming no channel on the daemon. */
  readonly channel: string;
}

/** A pattern demo the page can run, or one it cannot, saying why (R16), from its page's `asha-run` block. */
export type Demo =
  | (DemoBase & { readonly runnable: true; readonly scenarios: readonly DemoScenario[] })
  | (DemoBase & { readonly runnable: false; readonly reason: string; readonly scenarios: readonly [] });

/** A demo page whose block does not parse (R16). */
export interface DemoProblem {
  readonly pattern: string;
  readonly page: string;
  readonly problem: string;
}

/** `GET /v1/demos` (R16): `shipped` false, and no demos, when the daemon's root holds no `docs/patterns/`. */
export interface DemosResponse {
  readonly shipped: boolean;
  readonly demos: readonly (Demo | DemoProblem)[];
}

// ------------------------------------------------------------- saved state

/**
 * What a saved asset belongs to: an agent (`<channel>/<team or ->/<name>`), a channel (`<channel>`), or a team's notes
 * file (`<team>/server` or `<team>/user/<channel>/<key>`, docs/plans/archive/team-notes.md R15).
 */
type StateKind = 'agent' | 'channel' | 'team';

/** One saved asset, as `--list-state` prints it (docs/plans/archive/agent-persistence.md R5). */
export interface StateAsset {
  readonly kind: StateKind;
  readonly identity: string;
  /**
   * `unreadable`: an identity whose pointer or record does not read, or a stray file; its `savedAt` is `unknown`.
   * `transcript`: a channel's transcript files (docs/plans/archive/inspectable-logs.md R6), its `savedAt` the newest's change.
   */
  readonly asset: AgentAsset | ChannelAsset | 'transcript' | 'notes' | 'unreadable';
  readonly bytes: number;
  /** When the generation holding it was promoted, ISO 8601. */
  readonly savedAt: string;
  /** A bound is reached (R6, R14): later saves of it fail until reset or erase. */
  readonly full: boolean;
  /** A channel whose saved state was written while an agent that keeps memory was online on it (R7). */
  readonly tainted: boolean;
}

/** A persisted agent's record of unsaved deliveries (R9), when it holds any. */
export interface StatePending {
  readonly identity: string;
  readonly bytes: number;
  /** The oldest entry's savedAt. */
  readonly savedAt: string;
}

/** `GET /v1/state`. `totalBytes` counts every asset and every pending record. */
export interface StateListResponse {
  readonly assets: readonly StateAsset[];
  readonly pending: readonly StatePending[];
  readonly totalBytes: number;
}

/**
 * What a reset or an erase names (R5, R16): everything, a channel's agents and its board and files, or one agent
 * (`team` for a team member; a solo launch's `name` is its recipe's id).
 */
export type StateSelector =
  { readonly all: true } | { readonly channel: string; readonly name?: string; readonly team?: string };

/**
 * `POST /v1/state/reset`: the selector's fields, and `user` for R16's per-user erase.
 *
 * @public — part of the HTTP API's wire, for its clients (docs/architecture/index.md), though no harness code names it.
 */
export type StateResetRequest = (StateSelector & { readonly user?: string }) | { readonly notes: string };

/**
 * One removed thing: an asset, or (`pending`) an agent's record of unsaved deliveries, or (`unreadable`) an identity
 * whose pointer or record could not be read, or a stray file where the store keeps only directories — removed whole,
 * its bytes those of every file under it, so a corrupt store is always recoverable by the reset its error names.
 */
export interface StateRemoved {
  readonly kind: StateKind;
  readonly identity: string;
  /**
   * `resume`: a channel's resume record (docs/plans/film-crew.md R29a), which goes with the channel's reset. `job`: one
   * job's record, folders, sealed output and log (resource-scheduler R30), its identity `<channel>/<job id>`.
   */
  readonly asset: AgentAsset | ChannelAsset | 'pending' | 'resume' | 'transcript' | 'notes' | 'unreadable' | 'job';
  readonly bytes: number;
}

/** 200 to a reset without `user`. A refusal is 409 `{error, reason}` with reason `online` or `nothing_matches`, removing nothing. */
export interface StateResetResponse {
  readonly removed: readonly StateRemoved[];
}

/** Why a reset or an erase was refused before anything was removed (409). */
export type StateRefusalReason = 'online' | 'nothing_matches';

/** Why one identity's erase failed (R16), its previous generation kept. */
export type EraseFailureReason =
  'erase_unsupported' | 'exit_nonzero' | 'timeout' | 'bad_output' | 'save_failed' | 'erase_not_subset';

/**
 * One event of the SSE stream a reset with `user` answers (R16): per identity as it finishes, one of `erased`,
 * `no_memory` or `erase_failed`; then one `kept` per shared asset the selector covers; then `erase_done`.
 */
export type StateEraseEvent =
  | {
      readonly type: 'erased';
      readonly identity: string;
      readonly files: number;
      readonly bytes: number;
      readonly pendingMessages: number;
    }
  | { readonly type: 'no_memory'; readonly identity: string; readonly pendingMessages: number }
  /** `pendingMessages`: the user's unsaved messages already removed before the failure (the record is written first). */
  | {
      readonly type: 'erase_failed';
      readonly identity: string;
      readonly reason: EraseFailureReason;
      readonly pendingMessages: number;
    }
  | {
      readonly type: 'kept';
      readonly kind: StateKind;
      readonly identity: string;
      readonly asset: AgentAsset | ChannelAsset;
    }
  /** The user's lines removed from the channel's transcript (docs/plans/archive/inspectable-logs.md R6 (c)), before `erase_done`. */
  | { readonly type: 'transcript_erased'; readonly channel: string; readonly lines: number; readonly bytes: number }
  /** The user's notes file of one team on the channel removed (docs/plans/archive/team-notes.md R16), before `erase_done`. */
  | {
      readonly type: 'notes_erased';
      readonly team: string;
      readonly channel: string;
      readonly notes: number;
      readonly bytes: number;
    }
  | { readonly type: 'erase_done' }
  | { readonly type: 'error'; readonly reason: ConversationErrorReason; readonly detail: string };

/**
 * Written by `asha --server` (mode 0600, by create-and-rename) so the CLI can
 * find the daemon and authenticate to it.
 */
export interface DaemonFile {
  readonly pid: number;
  readonly port: number;
  /** The control credential: sent as `Authorization: Bearer <credential>` on every `/v1/` request. */
  readonly credential: string;
  /**
   * Written true when the daemon begins to stop; the file is removed once its lock is released (docs/plans/archive/debt-paydown.md
   * R14, R15). Absent while it runs. An older CLI ignores it.
   */
  readonly stopping?: true;
}

// ------------------------------------------------------------------ traces

/** The header an agent's chat, embed and conversation post carry: its own span, in W3C trace context form. */
export const TRACEPARENT_HEADER = 'traceparent';

/** A W3C trace context's parts: the trace and the parent span an agent's request continues. */
export interface TraceParent {
  readonly traceId: string;
  readonly spanId: string;
}

/** `00-<trace id>-<span id>-01`: version 00, sampled. */
export function formatTraceparent(parent: TraceParent): string {
  return `00-${parent.traceId}-${parent.spanId}-01`;
}

/** A `traceparent` value asha accepts — version 00, lowercase hex, non-zero IDs, sampled — or undefined. */
export function parseTraceparent(value: string | undefined): TraceParent | undefined {
  const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-01$/.exec(value ?? '');
  if (m === null) return undefined;
  const traceId = present(m[1], 'parseTraceparent: capture group 1 (trace id)');
  const spanId = present(m[2], 'parseTraceparent: capture group 2 (span id)');
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId };
}

/**
 * Why a span ended in error: the only status messages a span may carry
 * (docs/plans/archive/otel-traces.md R4). The model-call reasons are
 * ModelFailureReason's.
 */
export const TRACE_REASONS = [
  'handler_failed',
  'agent_left',
  'expired',
  'unanswered',
  'timeout',
  'unavailable',
  'upstream_error',
  'bad_response',
  'truncated',
  'refused',
  // A metered provider's refusals (extension-modules R18b, R19): every ModelFailureReason is a TraceReason.
  'budget_exceeded',
  'budget_meter_unavailable',
  // The images refusals (3d-modeler R10): every ModelFailureReason is a TraceReason.
  'images_unsupported',
  // The sound refusal (film-crew R35).
  'audio_unsupported',
  'invalid_arguments',
  // The memory refusal (resource-scheduler R10).
  'insufficient_resources',
] as const satisfies readonly string[];

/** One of TRACE_REASONS: why a span ended in error. */
export type TraceReason = (typeof TRACE_REASONS)[number];

/** A failed model call's span says why with its ModelFailureReason: every one is a TraceReason (checked by the compiler here). */
export function traceReasonOf(reason: ModelFailureReason): TraceReason {
  return reason;
}

/** The spans an agent sends: one per delivery, and one per chat, embed and conversation post. */
export const AGENT_SPAN_NAMES = ['delivery', 'chat', 'embed', 'post'] as const;
export type AgentSpanName = (typeof AGENT_SPAN_NAMES)[number];

// ---------------------------------------------------------------- blackboard

/** Bounds of one channel's blackboard (docs/plans/archive/agent-tools.md R10). */
export const BLACKBOARD_MAX_ENTRIES = 256;
/**
 * The most bytes of JSON one read answers with — `{entries, more}` as sent, which is what enters an agent's
 * context. A post whose entry would not fit one read alone is refused `entry_too_large`, so every entry can be
 * read (agent-tools R10; counted as text bytes until the completion review's finding 4, 2026-09-27).
 */
export const BLACKBOARD_MAX_READ_BYTES = 8 * 1024;

/** One blackboard entry. `author` is the poster's handle, taken from its token; `id` counts up from 1 per channel. */
export interface BlackboardEntry {
  readonly id: number;
  readonly author: string;
  /** ISO-8601. */
  readonly ts: string;
  readonly text: string;
  /**
   * The channel's session it was posted in: 1, plus one each time a persisted board is resumed
   * (docs/plans/archive/agent-persistence.md R14), so an agent can tell an earlier session's handles from this one's.
   */
  readonly session: number;
}

/** `GET /agent/v1/blackboard?since=<id>`: entries after `since`, in order, at most 8 KiB of text; `more` when some were left out. */
export interface BlackboardReadResponse {
  readonly entries: readonly BlackboardEntry[];
  readonly more: boolean;
}

/** `POST /agent/v1/blackboard` answers 200 with the stored entry. */
export interface BlackboardPostResponse {
  readonly entry: BlackboardEntry;
}

/**
 * The refusals of the blackboard routes, each `{error: <reason>}` with nothing stored: text over 8 KiB (413),
 * a post beyond 256 entries (409), empty text or a body that is not `{text: string}`, or a bad `since` (400).
 */
export const BLACKBOARD_REFUSALS = { entry_too_large: 413, blackboard_full: 409, invalid_arguments: 400 } as const;

/** One of BLACKBOARD_REFUSALS' keys: why a blackboard write was refused. */
export type BlackboardRefusal = keyof typeof BLACKBOARD_REFUSALS;

// ------------------------------------------------------------- team notes

/** A team note's scope (docs/plans/archive/team-notes.md R1, R2): one per team on this server, or one per (team, channel, user). */
export type NoteScope = 'server' | 'user';

/** Where a note was written (R5): the channel and the conversation whose delivery its writer held. */
export interface NoteOrigin {
  readonly channel: string;
  readonly conversation: string;
}

/**
 * One team note as the routes answer it (R6): `channel` and `user` only for a user note in `GET /v1/notes`, whose
 * reader is the owner; an agent reads its own user's notes and is told neither.
 */
export interface TeamNote {
  readonly id: string;
  readonly scope: NoteScope;
  readonly kind: string;
  readonly key: string;
  readonly text: string;
  readonly evidence: readonly string[];
  /** The writing member's name in its team. */
  readonly author: string;
  /** ISO 8601, the daemon's clock. */
  readonly at: string;
  readonly origin: NoteOrigin;
  readonly channel?: string;
  readonly user?: string;
}

/** `POST /agent/v1/notes/read` (R6): the conversation whose delivery the caller holds, and what to read. */
export interface NotesReadRequest {
  readonly conversation: string;
  readonly kinds: readonly string[];
  readonly keys?: readonly string[];
  readonly scopes?: readonly NoteScope[];
  readonly limit?: number;
}

/** Its 200: the notes, newest first (R10). */
export interface NotesReadResponse {
  readonly notes: readonly TeamNote[];
}

/** `POST /agent/v1/notes/write` (R6, R7): one note; its scope is its kind's. */
export interface NotesWriteRequest {
  readonly conversation: string;
  readonly kind: string;
  readonly key: string;
  readonly text: string;
  readonly evidence?: readonly string[];
}

/** Its 200: the note as stored, and how many of the file's oldest notes made room for it (R8). */
export interface NotesWriteResponse {
  readonly note: TeamNote;
  readonly evicted: number;
}

/**
 * The notes routes' refusals (R6), each `{error: <reason>, detail}` at its status, nothing written: a body that is not
 * the route's, a caller that is not a member launched with its team, a team with no notes, a conversation the caller
 * holds no delivery in, an undeclared kind, a member its kind does not name as a writer, and a 257th user.
 */
export const NOTES_REFUSALS = {
  invalid_arguments: 400,
  not_a_member: 403,
  no_notes: 403,
  no_delivery: 400,
  unknown_kind: 400,
  not_a_writer: 403,
  notes_full: 409,
} as const;

/** One of NOTES_REFUSALS' keys: why a notes read or write was refused. */
export type NotesRefusal = keyof typeof NOTES_REFUSALS;

/** A notes route's refusal body (R6). */
export interface NotesRefused {
  readonly error: NotesRefusal;
  readonly detail: string;
}

/** The welcome's `notes` (R12): each kind its team declares, its scope, and whether this member writes it. */
export interface WelcomeNotes {
  readonly kinds: readonly { readonly kind: string; readonly scope: NoteScope; readonly write: boolean }[];
}

/**
 * `GET /v1/notes` (R17): the team's notes, newest first, each user note with its channel and user; and the files read
 * and their bytes.
 */
export interface NotesListResponse {
  readonly notes: readonly TeamNote[];
  readonly files: number;
  readonly bytes: number;
}

// ------------------------------------------------------------- applications

/**
 * An application's state (docs/plans/applications.md, Version 1, R58), computed at each request: `ready`, its team not
 * installed, or its bundle's files not as its `bundle.json` lists them.
 */
export type AppState = 'ready' | 'files changed' | `team ${string} not installed`;

/** One application as `GET /v1/apps` lists it (R58). */
export interface AppSummary {
  readonly slug: string;
  readonly title: string;
  readonly summary: string;
  readonly version: string;
  /** The bundle id: the sha256 of its `ui/` files' sorted `<sha256>  <path>` lines (docs/plans/applications.md §1). */
  readonly bundle: string;
  /** The contract the bundle needs: this major, at least this minor. */
  readonly contract: { readonly major: number; readonly minMinor: number };
  readonly teams: readonly string[];
  readonly state: AppState;
}

/** `GET /v1/apps` (R58). */
export interface AppsResponse {
  /** The contract the host speaks. */
  readonly contract: { readonly major: number; readonly minor: number };
  /** The capabilities the local host has, sorted by code unit. */
  readonly capabilities: readonly string[];
  readonly version: string;
  readonly build: string;
  readonly apps: readonly AppSummary[];
}

/** An application's run (R59): the shape of contract 1.0's `RunState` (src/app-kit/contract.ts). */
export interface AppRunState {
  readonly app: string;
  readonly team: string;
  readonly channel: string;
  /** Every roster member is online on the channel. */
  readonly up: boolean;
  readonly roster: readonly { readonly member: string; readonly entry: boolean; readonly model: string }[];
  readonly tools: readonly {
    readonly module: string;
    readonly tool: string;
    readonly model: string;
    readonly rungs: readonly string[];
  }[];
  readonly agents: readonly { readonly handle: string; readonly member: string }[];
}

/** One message of an application's history (R59), as the channel's transcript holds it. */
export interface AppHistoryMessage {
  readonly id: string;
  readonly from: string;
  /** A handle, a user id, or null for everyone. */
  readonly to: string | null;
  readonly kind: MessageKind;
  readonly text: string;
  readonly at: string;
  /** Null for a message of no conversation. */
  readonly conversation: string | null;
  /** The conversation's user; null with no conversation. */
  readonly user: string | null;
  readonly asks: boolean;
  readonly files: readonly ReturnedFile[];
}

/** `GET /v1/apps/run?app=` (R59): the run and the channel's newest 50 messages, oldest first. */
export interface AppRunResponse {
  readonly run: AppRunState;
  readonly history: readonly AppHistoryMessage[];
}

/** `POST /v1/apps/run`'s closed body (R60): the slug, and nothing else. */
export interface AppRunRequest {
  readonly app: string;
}

/**
 * One event of `POST /v1/apps/run`'s stream (R60): the launch's own events as `POST /v1/agents` streams them, ending in
 * `run` once every member is online, in the launch's `error` (`licences_not_agreed` with its agreement among them), or
 * in `partly_up` when some and not all members were online and nothing was started.
 */
export type AppRunEvent =
  | LaunchEvent
  | { readonly type: 'run'; readonly run: AppRunState }
  | { readonly type: 'error'; readonly reason: 'partly_up'; readonly detail: string };

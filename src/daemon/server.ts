// The daemon's HTTP server: the control API (CLI → daemon) and the agent API
// (container → daemon), on one loopback listener. Every request passes the
// guard first — its Host and Origin headers, then who its caller is: the main
// key, the relay's own credential, an application key or an opening code on
// `/v1/…`, an agent token on `/agent/…` — and the caller's route table before
// any route runs; every handler is given the caller (docs/plans/chat.md,
// design 5.5, R1, R2). Four routes are
// long-lived streams: a conversation, a launch and a channel watch, to the CLI,
// as server-sent events (docs/plans/archive/model-streaming.md R5), and an agent's
// channel stream, to the agent, as NDJSON. All carry heartbeats so the other
// end can bound inactivity.

import { boundedJobStart, type JobAnswer, type JobService } from './jobs/service.js';
import { jobStartNames } from './jobs/start-request.js';
import type { DatasetStager } from './datasets/index.js';
import type { RunModelService } from './run-models/service.js';
import type { ResourcesView } from './resources/scheduler.js';
import { timingSafeEqual } from 'node:crypto';
import { type EventEmitter, once } from 'node:events';
import { createServer, type IncomingMessage, type Server, type ServerOptions, type ServerResponse } from 'node:http';

import {
  NAME_PATTERN,
  SEND_LABEL,
  sendLabelProblem,
  Routes,
  TRACEPARENT_HEADER,
  type Attachment,
  parseTraceparent,
  type AgentStreamEvent,
  type AgentLaunchResponse,
  type AgentSummary,
  BLACKBOARD_REFUSALS,
  NOTES_REFUSALS,
  type NotesRefused,
  type BlackboardPostResponse,
  type BlackboardReadResponse,
  type CallAnswerResponse,
  type CallRequest,
  type ConsultResponse,
  type ConversationBudgetRequest,
  type ConversationErrorReason,
  type ConversationEvent,
  budgetProblem,
  type ConversationMessage,
  type HealthResponse,
  type ModelsInUseResponse,
  type ChannelStopEvent,
  type LaunchEvent,
  type RosterResponse,
  type SpaceEvent,
  type StateEraseEvent,
  type StateListResponse,
  type StateResetResponse,
  type StateSelector,
  type StopResponse,
  type UploadRefusal,
  type DefinitionsResponse,
  type DemosResponse,
  type TelemetryResponse,
  userIdProblem,
  type TraceParent,
  type WatchEvent,
  type LicencesNotAgreedEvent,
  type LicencesRequest,
  rungsProblem,
  type LaunchRungs,
  type AppRunEvent,
  type AppRunResponse,
  type AppRunState,
  type StartedConversationEvent,
  type FileDeleteResponse,
  type AppHealthResponse,
  type AppKeyResponse,
  type AppOpenResponse,
  type DirectProofAnswer,
  type DirectProofAsk,
} from '../shared/protocol.js';
import type { SizeResponse, SpaceResponse } from '../shared/allowance.js';
import { present } from '../shared/assert-present.js';
import { byCodeUnit } from '../shared/order.js';
import { traceIdFor } from '../shared/trace-id.js';
import { SSE_CONTENT_TYPE, SSE_HEARTBEAT, SSE_MAX_UNWRITTEN_BYTES, sseEvent } from '../shared/sse.js';
import type { WorkflowsResponse } from '../shared/workflow.js';
import {
  AgentRequestForbidden,
  AgentRequestInvalid,
  AgentStartFailed,
  apiRefusalOf,
  ChannelStopFailed,
  TeamLaunchFailed,
  ThreadEraseIncomplete,
  classify,
  type AgentSupervisor,
  type OnlineAgent,
} from './agents/index.js';
import { StateSaveEnded, StateSaveFailed } from './agents/persisted.js';
import { zoneProblem } from './agents/time-zone.js';
import { ThreadEraseFailed } from './transcripts/index.js';
import {
  CallRefused,
  ChannelNameInvalid,
  ChannelRequestInvalid,
  NotAwaiting,
  PendingFull,
  UnknownTopic,
  UserIdInvalid,
  type CallAnswer,
  type Channel,
  type Channels,
} from './channel/index.js';
import { RETURNED_FILE_ID, selectorProblem } from './state/index.js';
import { SpaceBusy, type DownloadSink, type FileSpaces } from './files/index.js';
import type { SavedDownloads } from './files/saved.js';
import {
  PORTAL_ERROR_MAX_BYTES,
  parsePortalError,
  portalHeaders,
  type PortalErrorLog,
  type PortalFiles,
} from './portal/index.js';
import type { Logger } from './log.js';
import { NOTES_TEAM_ID } from './notes/index.js';
import { NotesBodyUnparsed, notesQueryProblem, type NotesAnswer } from './notes/service.js';
import type { AppsServer } from './apps/index.js';
import { STOPPING, type ApiCalls } from './apps/api-calls.js';
import type { ApiStreams } from './apps/api-streams.js';
import type { ModuleSetup, SetupAnswer } from './apps/module-setup.js';
import { KeyReused, type PostedSend, type SendHold, type Sends } from './apps/sends.js';
import {
  answerApiCall,
  answerApiEvents,
  attachApiMember,
  loggedSlug,
  sendFailure,
  serveApiCall,
} from './apps/api-route.js';
import {
  APP_API_ROUTE,
  Forbidden,
  RETURNED_FILE_ROUTE,
  SESSION_KEY_ROUTES,
  admits,
  appKeyOf,
  capabilitiesOfKey,
  ownApp,
  ownChannel,
  mayAgree,
  ownerOnly,
  ownerOnlyAgreement,
  ownerOnlySetup,
  toldSetup,
  ownUser,
  type Caller,
  type LicenceOffers,
} from './apps/key-routes.js';
import type { AppKey, AppKeys } from './apps/keys.js';
import type { KeyView } from './apps/key-view.js';
import type { SessionWrites } from './apps/session-writes.js';
import type { DirectProofs } from './apps/direct-proof.js';
import type { Traded } from './apps/session-keys.js';
import {
  accessRefusal,
  isSessionKey,
  sessionApps,
  sessionFailure,
  sessionKeyOf,
  sessionRefusal,
  sessionStop,
  type SessionKey,
  type WebAccess,
} from './apps/session-rules.js';
import { cleaner } from './cloud/channel-content.js';
import { SessionContent, type SessionHistoryMessage } from './cloud/session-content.js';
import {
  INPUT_OFF_DETAIL,
  NotPostable,
  type Accepted,
  type Following,
  type HeldPrompt,
  type HeldPrompts,
} from './apps/held.js';
import { appChannel, appOfChannel, handleNumber, isAppChannel, memberOf, watchedBy, type AppRuns } from './apps/run.js';
import type { HeldUpload, HeldUploads } from './files/held.js';
import { LicencesNotAgreed, LicencesRequestInvalid, parseLicencesRequest } from './licences/index.js';
import { OpenAiRequestInvalid, errorBody, modelsBody } from './model-gateway/openai.js';
import { intervalEvery, serveChatCompletion, type ChatAnswer } from './model-gateway/serve.js';
import type { ApiFamily, RefusalLog, RefusalReason, Schedule } from './refusal-log/index.js';
import type { RepoRoutes } from './repo/routes.js';
import type { InstallRoute } from './workspace/route.js';
import { TraceRequestInvalid, parseOtlpTraces, receiveSpans, type TraceFileWriter } from './traces/index.js';

export interface DaemonServerProps {
  readonly supervisor: AgentSupervisor;
  readonly channels: Channels;
  /** The channel file spaces: the space, upload and download routes (docs/plans/archive/agent-files.md R3a, R12a). */
  readonly files: FileSpaces;
  /** The files people sent, kept until a message goes with them, whoever is on their channel (applications R81a). */
  readonly uploads: Pick<
    HeldUploads,
    'take' | 'find' | 'body' | 'keep' | 'went' | 'refused' | 'forget' | 'holds' | 'reset' | 'listedWith'
  >;
  /**
   * A returned file of a channel with no space in this run, read from its saved files (files/saved.ts;
   * docs/plans/archive/image-generation.md R39): what `GET /v1/channel/files/<id>` answers from once the spaces know no such id,
   * and what `DELETE` of it deletes from, or records a live delete in (docs/plans/archive/files-delete-rename.md R17).
   */
  readonly savedFiles: Pick<SavedDownloads, 'download' | 'delete' | 'recordLive' | 'knows'>;
  readonly logger: Logger;
  readonly version: string;
  /** Fingerprint of the compiled code this daemon runs. */
  readonly build: string;
  /** When the daemon started, ISO 8601. */
  readonly startedAt: string;
  /** What started it, when no command did: `launchd:<label>` (docs/plans/archive/persistent-macos.md R11). */
  readonly startedBy?: string;
  /** This daemon's run id, 8 hex drawn at its start (compose.ts): every agent's welcome carries it (film-crew R4a). */
  readonly runId: string;
  readonly pid: number;
  /** A heartbeat line is written this often on every open stream. */
  readonly heartbeatMs: number;
  /**
   * The control credential: every `/v1/` request must carry it as
   * `Authorization: Bearer <credential>`. Generated by the daemon at each start.
   */
  readonly credential: string;
  /**
   * The relay's own credential (docs/plans/chat.md, design 5.5, R4): made at each start, held in the daemon's memory
   * and written nowhere, so the daemon tells the relay from the command line. It reaches the main key's routes.
   */
  readonly relayCredential: string;
  /**
   * The application keys and their one-time opening codes (docs/plans/chat.md R3; src/daemon/apps/keys.ts): a local key's
   * code and its trade, and one view of the local keys and a website session's (apps/key-view.ts; chat part 2, T7), in
   * which every key is found and every stream and call under one listens for its end.
   */
  readonly appKeys: Pick<AppKeys, 'openingCode' | 'trade'> & Pick<KeyView, 'find' | 'onEnd' | 'end'>;
  /**
   * The website's access to this server's applications now (chat part 2, T7; cloud/channel-settings.ts `webAccessOf`):
   * a session key's request is refused `switch_off` while it is `off`, and every one but `GET` `input_off` while it is
   * `watch`. A local key, the main key and the relay's are not held to it.
   */
  readonly webAccess: () => WebAccess;
  /**
   * The website origin of this server's binding (cloud/client.ts `webOrigin`), or undefined with no binding or for a cloud
   * that has none: the one origin a page key of a website session is tied to (S-m).
   */
  readonly webOrigin: () => string | undefined;
  /**
   * The trade of a website session's opening code for a page key of the website's origin (apps/session-keys.ts `trade`;
   * chat part 2, T10, R193): what `POST /v1/apps/key` sent from that origin trades with, never the local store. The code
   * is spent whatever the answer; null, the origin no code is made for, spends a code shown in a wrong way (R205).
   */
  readonly sessionTrade: (code: string, origin: string | null) => Traded;
  /**
   * The proofs of the website sessions (apps/direct-proof.ts; chat part 2, T10, R193): what `POST /v1/apps/proof`
   * answers with, while a website origin is configured.
   */
  readonly proofs: Pick<DirectProofs, 'answer'>;
  /** What nothing written under a session key may hold: the server's secrets, as the relay's (R29, R122). */
  readonly secrets: () => readonly string[];
  /** An application's optional modules: their state, the owner's key and limits, and a test (apps/module-setup.ts). */
  readonly moduleSetup: Pick<ModuleSetup, 'status' | 'save' | 'test'>;
  /** The licence agreements each application key was shown, the only ones it may agree to (apps/key-routes.ts, R16). */
  readonly licenceOffers: Pick<LicenceOffers, 'offer' | 'offerAgain' | 'offered'>;
  /** This Mac's account as a user id: the user of an opening code asked for without one. */
  readonly loginUser: string;
  /**
   * The channel whose returned file `id` is, live in a space or in a channel's saved files; undefined for an id neither
   * knows. What holds an application key to its own channel's files.
   */
  readonly fileChannel: (id: string) => Promise<string | undefined>;
  /** The port the daemon listens on; known once it is listening. `Host` and `Origin` must name it. */
  readonly port: () => number;
  /** How containers address the host (`ContainerRuntime.hostAddress`): an allowed `Host` on `/agent/` only. */
  readonly agentHostAddress: string;
  /** Where refusals (401, 403) are logged, bounded. */
  readonly refusals: RefusalLog;
  /** Where the spans agents send are recorded. */
  readonly traces: TraceFileWriter;
  /**
   * True once the daemon is stopping: `/v1/` then answers 503, so nothing new
   * starts while the agents finish their started work over `/agent/`.
   */
  readonly stopping: () => boolean;
  /** The portal's files, read at the daemon's start (docs/plans/archive/portal.md R2). */
  readonly portal: PortalFiles;
  /** Where the page's failure reports are logged, bounded (R6). */
  readonly portalErrors: PortalErrorLog;
  /** The applications' pages, read at the daemon's start (docs/plans/archive/applications.md, Version 1, R56). */
  readonly apps: Pick<AppsServer, 'file' | 'get'>;
  /** The applications' control routes' logic (R58 to R60; src/daemon/apps/run.ts). */
  readonly appRuns: Pick<AppRuns, 'list' | 'run' | 'check' | 'start' | 'cancel'>;
  /**
   * The prompts held for an application's team to start (docs/plans/chat.md step 10, R45 to R50; src/daemon/apps/held.ts):
   * a message sent with `start: true` is held here until every member is online, and a stop of the channel cancels it.
   */
  readonly held: Pick<HeldPrompts<HeldRequest>, 'accept' | 'follow' | 'forget' | 'stopped' | 'of'>;
  /**
   * The calls to the agents that serve an application's API, and each one's document (docs/plans/chat.md, step 7;
   * src/daemon/apps/api-calls.ts): the page's call and the agent's answer to it, and an agent's stream joining and leaving.
   */
  readonly apiCalls: Pick<
    ApiCalls,
    | 'attach'
    | 'left'
    | 'joined'
    | 'serving'
    | 'documentDecided'
    | 'request'
    | 'now'
    | 'timer'
    | 'holds'
    | 'answer'
    | 'refuse'
    | 'failureId'
  >;
  /**
   * The streams of an application's API (docs/plans/chat.md, step 8; src/daemon/apps/api-streams.ts): a stream
   * operation is opened for a page, and the agent's batches of events are passed to it.
   */
  readonly apiStreams: Pick<ApiStreams, 'open' | 'events' | 'refuse' | 'holds'>;
  /** The writes in flight under a website session's key, which the website's input or switch going ends (R237). */
  readonly sessionWrites: Pick<SessionWrites, 'hold'>;
  /**
   * The memory of a page's sends by their key (docs/plans/chat.md step 9, R17, R42; src/daemon/apps/sends.ts): a send that
   * names a `key` posts one message however often it is sent.
   */
  readonly sends: Pick<Sends, 'begin'>;
  /** The scheduler's view with every job not discarded (docs/plans/archive/resource-scheduler.md R33). */
  readonly resources: () => Promise<ResourcesView>;
  /** Each online agent's telemetry on a channel, a valid channel name (R10). */
  readonly telemetry: (channel: string) => TelemetryResponse;
  /** Every recipe and team the daemon can launch, read now (docs/plans/archive/portal-scene-chat.md R13). */
  readonly definitions: () => Promise<DefinitionsResponse>;
  /** Every pattern demo under the daemon's root, read now (portal-scene-chat R16). */
  readonly demos: () => Promise<DemosResponse>;
  /**
   * Every agent workflow under the daemon's root, read now (docs/plans/archive/workflows.md R2); `all` adds the gate's own,
   * which a plain listing leaves out.
   */
  readonly workflows: (all: boolean) => Promise<WorkflowsResponse>;
  /** The daemon's one stop trigger, for `POST /v1/stop` (R14): the stop begins, logged with source `portal`. */
  readonly requestStop: () => void;
  /**
   * After a channel's stop, each model server no agent needs stopped (docs/plans/archive/portal-demo-stop.md R3): resolves
   * with the models stopped.
   */
  readonly stopIdleModels: () => Promise<string[]>;
  /**
   * Called as each request or stream begins; the function it returns is called once its response has closed, however
   * it closed: the daemon's last-activity time counts from the last (Cloud Connect's check-in; it has no idle stop).
   */
  readonly activity: () => () => void;
  /**
   * A monotonic clock in ms (`performance.now()` in the daemon): how long a request has waited for its head, for the
   * slow-request line (SLOW_REQUEST_MS).
   */
  readonly now: () => number;
  /**
   * The slow-request line's timer, one per request, cancelled when its response closes (`timerSchedule`, an unref'd
   * setTimeout, in the daemon).
   */
  readonly schedule: Schedule;
  /** The two repository routes' work (docs/plans/archive/coding-agent.md R12, R20; src/daemon/repo/routes.ts). */
  readonly repo: Pick<RepoRoutes, 'copyIn' | 'copyOut'>;
  /** A workspace team's install route's work (docs/plans/archive/coding-team.md R36; src/daemon/workspace/route.ts). */
  readonly install: Pick<InstallRoute, 'install'>;
  /** The jobs routes' answers (docs/plans/archive/resource-scheduler.md R24, R25, R30; src/daemon/jobs/service.ts). */
  readonly jobs: Pick<JobService, 'start' | 'status' | 'cancel' | 'discard' | 'collect' | 'controlCancel'>;
  /** The run-model routes' answers (docs/plans/archive/model-training-team.md R33; src/daemon/run-models/service.ts). */
  readonly runModels: Pick<RunModelService, 'post' | 'delete'>;
  /** The dataset stage's and search's answers (docs/plans/archive/model-training-team.md R20; src/daemon/datasets/index.ts). */
  readonly datasets: Pick<DatasetStager, 'stage' | 'search'>;
}

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_TEXT_CHARS = 100_000;

/** A blackboard read's `since`: a whole number 0–999,999,999 (both blackboard read routes; agent-tools R10, patterns-phase-4 R2). */
const BLACKBOARD_SINCE = /^(0|[1-9]\d{0,8})$/;

class BadRequest extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequest';
  }
}

/** A message names an upload the server does not keep (applications R82): 400 `upload_gone`, and nothing is posted. */
class UploadGone extends BadRequest {
  readonly reason = 'upload_gone';
}

/**
 * A request's target as route() reads it, or undefined for one that is no URL: its path made canonical (dot segments
 * resolved, an absolute form's own path), the path every route, check and log record uses. The scheme and host are
 * never used: https avoids sonarjs flagging a literal http:// it would never connect over, as a plain parsing base for
 * the path Node already received. A server's request always has its url (Node sets it from the request line).
 */
function targetOf(req: IncomingMessage): URL | undefined {
  const target = present(req.url, 'the request URL');
  return URL.canParse(target, 'https://daemon') ? new URL(target, 'https://daemon') : undefined;
}

/** What a failure's record names for a target that is no URL: route() answered it 400 before anything could fail. */
const NO_PATH = '(a target that is no URL)';

/**
 * A request whose response has sent no head this long after it arrived is logged `http.slow_request` (info), once,
 * while it is still open. Half the agents' 10,000 ms bound on a request to the daemon (the images' requestTimeoutMs),
 * so a request heading for that bound is on record before an agent gives up on it. The routes that answer at once take
 * milliseconds, and a stream sends its head at once, so neither is ever logged however long it stays open; a call that
 * answers only when its work ends — a model or module call — is, and an agent's bound can cut exactly that. fx-i1 at
 * 3d2f15714 lost its producer to a request the daemon left no record of, having no access log.
 */
export const SLOW_REQUEST_MS = 5_000;

/**
 * Arms SLOW_REQUEST_MS for `req`, cancelled when `res` closes: if it fires with no head sent, logs `http.slow_request`
 * with `method`, `route` (loggedPath's: no query, every credential redacted, an application's API path cut) and `ms`,
 * how long the request has waited. A record its log cannot write has been said on stderr already (log.ts), and is never
 * thrown from the timer, where a throw would end the daemon.
 */
function watchSlow(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): void {
  const arrived = props.now();
  const cancel = props.schedule(() => {
    if (res.headersSent) return;
    const path = targetOf(req)?.pathname;
    try {
      props.logger.info('http.slow_request', {
        method: req.method,
        route: path === undefined ? NO_PATH : loggedPath(props, req, path),
        ms: Math.round(props.now() - arrived),
      });
    } catch {
      // Already said: the log echoed the record on stderr with `unwritten`, why its file could not take it (log.ts).
    }
  }, SLOW_REQUEST_MS);
  res.once('close', cancel);
}

export function createDaemonServer(props: DaemonServerProps): Server {
  // requireHostHeader off: Node would answer a request without Host with its own 400, unlogged; the guard
  // refuses it like any foreign Host (403, http.refused). The option exists since Node 20 (the integration
  // test 'answers 403 to a foreign Host' proves it on the Node that runs the gate); @types/node 22.13 lacks it.
  return createServer({ requireHostHeader: false } as ServerOptions, (req, res) => {
    const ended = props.activity();
    res.once('close', () => {
      ended();
    });
    watchSlow(props, req, res);
    route(props, req, res).catch((error: unknown) => {
      requestFailed(props, req, res, error);
    });
  });
}

/**
 * The responses a session key's end cut before they were answered (sessionAdmitted; R131): a request of one whose body's
 * read is cut with it is an ordinary end and no defect of the daemon's (security review 2); any other failure of it is.
 */
const endedBySession = new WeakSet<ServerResponse>();

/**
 * A website session's send or team start in flight under its key (R237, R241, R245): whether it has reached the team
 * (its message posted, or its start inside its launch), and, for a send whose stream is open and not yet posted, how
 * that stream says it was not sent.
 */
interface WebWrite {
  reached: boolean;
  notSent: (() => void) | undefined;
}

/** The website sessions' sends and starts in flight, by their response (sessionAdmitted). */
const webWrites = new WeakMap<ServerResponse, WebWrite>();

/** The routes whose write under a website session's key is held so, beside the API's (api-route.ts). */
const HELD_WRITE_ROUTES: ReadonlySet<string> = new Set([`POST ${Routes.conversations}`, `POST ${Routes.appsRun}`]);

/** The send or start of `res` has reached the team: a cut from now on may have come after it ran. */
function reachedTeam(res: ServerResponse): void {
  const write = webWrites.get(res);
  if (write !== undefined) write.reached = true;
}

/**
 * How the open stream of `res`, a send not yet posted, says it was not sent; said at once if the send was cut already
 * (its refusal is then the answer, and the stream is ended before it began).
 */
function notSentBy(res: ServerResponse, notSent: () => void): void {
  const write = webWrites.get(res);
  if (write !== undefined) write.notSent = notSent;
}

/**
 * A website session's send or start held while it runs (R245), ended when the website's input or switch goes: one that
 * has reached the team is cut, so its page reads that what it asked may already have been done (a message stays
 * posted, a launch goes on, R241); a send whose stream is open and not yet posted says `not_sent` and ends, and is not
 * posted; one with no answer begun is refused now, in the access's fixed sentence, and nothing of it goes on. A held
 * start's prompt is told `not_sent` by the held prompts themselves (`HeldPrompts.inputOff`).
 */
function holdWebWrite(props: DaemonServerProps, res: ServerResponse): void {
  const write: WebWrite = { reached: false, notSent: undefined };
  webWrites.set(res, write);
  const letGo = props.sessionWrites.hold((failure) => {
    props.logger.info('http.session_write_cut', { code: failure.code, reached: write.reached });
    if (write.reached) {
      endedBySession.add(res);
      res.destroy();
      return;
    }
    if (write.notSent !== undefined) write.notSent();
    else if (!res.headersSent) {
      endedBySession.add(res);
      sendFailure(res, present(accessRefusal(failure.code === 'input_off' ? 'watch' : 'off', 'POST'), 'a refusal'));
    }
  });
  res.once('close', letGo);
}

/** Whether `error` is a request's body read cut off (Node's `aborted`, ECONNRESET), and nothing else. */
function readCut(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ECONNRESET';
}

/**
 * Every request's last line (PRINCIPLES §9, §11), for whatever its route threw. A response whose head has gone is cut,
 * whatever was thrown, a client error too: no answer can follow a head, and its reader must never take what came for
 * the whole. Before a head, a client error is its 400 or 409, unlogged, and anything else a defect, answered 500. The
 * cut or the answer comes first and the record after, so a log write that fails finds the client served already; that
 * failure the log has said on stderr, with the record (log.ts), and it is never thrown on: nothing is above this catch
 * to take a throw, and a rethrow would be an unhandled rejection, the daemon's end. (Before 2026-10-23, a client error
 * after a head reached sendJson, which threw ERR_HTTP_HEADERS_SENT, and the record came before the cut: either left
 * the response open and the rejection unhandled; found by the cleanup review's R1-COV-005 work.)
 */
function requestFailed(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse, error: unknown): void {
  // The OpenAI-compatible routes answer every refusal and defect in OpenAI's error shape
  // (docs/plans/archive/openai-compatible-endpoint.md R14); every other route as it always has.
  const path = targetOf(req)?.pathname;
  if (endedBySession.has(res) && readCut(error)) {
    // Nothing is left to answer: the session ended, and its key's response with it.
    props.logger.info('http.session_ended', {
      method: req.method,
      url: path === undefined ? NO_PATH : loggedPath(props, req, path),
    });
    return;
  }
  const openAi = path !== undefined && OPENAI_PATHS.has(path);
  let failure: string | undefined;
  if (res.headersSent) res.destroy(error as Error);
  else {
    const refusal = clientRefusal(error);
    if (refusal !== undefined) {
      answerRefusal(res, refusal, path, openAi);
      return;
    }
    failure = answerDefect(props, res, path, openAi);
  }
  try {
    props.logger.error('http.handler_failed', {
      method: req.method,
      url: path === undefined ? NO_PATH : loggedPath(props, req, path),
      // The id an API path's page was given, to find this record by (undefined, so absent from the line, elsewhere).
      failure,
      error,
    });
  } catch {
    // Already said: the log echoed the record on stderr with `unwritten`, why its file could not take it (log.ts).
  }
}

/** Whether `path` is an application's API path, whose every answer that is not the agent's own is design 5.11's form (R17). */
function isApiPath(path: string | undefined): boolean {
  return path !== undefined && APP_API.test(path);
}

/** A client's error answered: as design 5.11's `bad_request` on an API path, else in the body `clientRefusal` made. */
function answerRefusal(
  res: ServerResponse,
  refusal: NonNullable<ReturnType<typeof clientRefusal>>,
  path: string | undefined,
  openAi: boolean,
): void {
  if (isApiPath(path)) sendFailure(res, { code: 'bad_request', message: refusal.message, retryable: false });
  else sendJson(res, refusal.status, openAi ? errorBody(refusal.status, refusal.code, refusal.message) : refusal.body);
}

/**
 * A defect answered 500: on an API path in design 5.11's form with a failure id and nothing else the page may read (the
 * id is returned, for the log record that names the cause); elsewhere as it always was, with no id.
 */
function answerDefect(
  props: DaemonServerProps,
  res: ServerResponse,
  path: string | undefined,
  openAi: boolean,
): string | undefined {
  if (isApiPath(path)) {
    const failure = props.apiCalls.failureId();
    sendFailure(
      res,
      { code: 'api_failed', message: `the call failed unexpectedly; its id is ${failure}`, retryable: false },
      { status: 500 },
    );
    return failure;
  }
  const message = 'internal error; see the daemon log';
  sendJson(res, 500, openAi ? errorBody(500, 'internal_error', message) : { error: message });
  return undefined;
}

/**
 * A client's error, answered and not logged (requestFailed): its status, its OpenAI `code`, its message, and asha's
 * own body — a call's refusal naming its reason, which the agent acts on (docs/plans/archive/agent-calls.md R2, R5, R6).
 * Undefined for anything else: a defect.
 */
function clientRefusal(
  error: unknown,
): { readonly status: number; readonly code: string; readonly message: string; readonly body: unknown } | undefined {
  if (error instanceof OpenAiRequestInvalid)
    return { status: error.status, code: error.code, message: error.message, body: { error: error.message } };
  if (!(
    error instanceof BadRequest ||
    error instanceof AgentRequestInvalid ||
    error instanceof ChannelNameInvalid ||
    error instanceof UserIdInvalid ||
    error instanceof ChannelRequestInvalid ||
    error instanceof KeyReused ||
    error instanceof TraceRequestInvalid
  ))
    return undefined;
  const status = error instanceof ChannelRequestInvalid || error instanceof KeyReused ? 409 : 400;
  if (error instanceof CallRefused)
    return { status, code: error.reason, message: error.message, body: { error: error.message, reason: error.reason } };
  const reason = error instanceof UploadGone || error instanceof KeyReused ? { reason: error.reason } : {};
  return { status, code: 'invalid_request', message: error.message, body: { error: error.message, ...reason } };
}

/** The OpenAI-compatible routes' paths, whose every refusal is OpenAI's error shape (R14). */
const OPENAI_PATHS: ReadonlySet<string> = new Set([Routes.agentChatCompletions, Routes.agentModels]);

const REFUSED: Readonly<Record<RefusalReason, readonly [status: number, message: string]>> = {
  host_forbidden: [403, 'forbidden Host header'],
  origin_forbidden: [403, 'forbidden Origin header'],
  credential_missing: [401, 'missing control credential; the CLI reads it from daemon.json'],
  credential_invalid: [401, 'invalid control credential'],
  token_missing: [401, 'missing or unknown agent token'],
  token_invalid: [401, 'missing or unknown agent token'],
  forbidden: [403, 'forbidden: this credential does not reach that'],
};

function apiFamily(path: string): ApiFamily {
  if (path === '/v1' || path.startsWith('/v1/')) return 'v1';
  if (path === '/agent' || path.startsWith('/agent/')) return 'agent';
  return 'other';
}

/**
 * What the guard lets on without a caller (chat part 2, T10; design 5.8a): a browser's preflight from the website's own
 * origin, a proof asked for, and a trade of a website session's code refused for want of room (its code spent; `reason`
 * is for the log alone).
 */
type Uncalled =
  | { readonly kind: 'preflight'; readonly origin: string }
  | { readonly kind: 'proof'; readonly origin: string }
  | { readonly kind: 'trade_busy'; readonly reason: string };

/** The guard's answer: who the request comes from, what it may have without a caller, or why it is refused. */
type Admission = Caller | Uncalled | RefusalReason;

/** Every return of guard()'s typed as its result (sonarjs/function-return-type), as notesResetArgs' are (cli/state.ts). */
const guarded = (answer: Admission): Admission => answer;

/** The request's one `Origin` header; undefined with none, and `null` when it carries more than one. */
function originHeader(req: IncomingMessage): string | undefined | null {
  const sent = req.headersDistinct['origin'] ?? [];
  return sent.length > 1 ? null : sent[0];
}

/** The request's one `Host` header; undefined with none or more than one (Node's own `headers.host` keeps the first). */
function hostHeader(req: IncomingMessage): string | undefined {
  const sent = req.headersDistinct['host'] ?? [];
  return sent.length === 1 ? sent[0] : undefined;
}

/**
 * Whether the request's target names no host, or one of `hosts`: an absolute-form target (`http://host/…`, RFC 9112
 * 3.2.2) names the host it is meant for, and one that is not this server is refused as a wrong `Host` is.
 */
function targetIsOurs(req: IncomingMessage, hosts: readonly string[]): boolean {
  const target = present(req.url, 'the request URL');
  return !URL.canParse(target) || hosts.includes(new URL(target).host);
}

/**
 * The website origin this server is configured with (`props.webOrigin()`), when the request is a `/v1/` request that
 * carries exactly it as its one `Origin`; undefined for any other (design 5.8a, S-m: with no configured origin, no
 * request is the website's). Read once a request, so every check of it sees the same.
 */
function websiteOf(props: DaemonServerProps, req: IncomingMessage, api: ApiFamily): string | undefined {
  const stage = props.webOrigin();
  return stage !== undefined && api === 'v1' && originHeader(req) === stage ? stage : undefined;
}

/**
 * Who the request comes from, or why it is refused: the daemon's one check, before any route reads the request (R1).
 * In order (R94): `Host` must be one header, exactly the daemon's loopback address (or, on `/agent/`, the containers'
 * name for the host) with its port, and an absolute-form target must name the same; an `Origin`, when sent, must be
 * one, the daemon's own, or on `/v1/` the website's (`website`, {@link websiteOf}), before any credential is read; a preflight from the website is answered as one, reading none;
 * then a path of no API family is the page's own files, `/v1/` needs one of its credentials ({@link controlCaller}) or
 * is the proof, and `/agent/` a live agent token, each only as `Authorization: Bearer`. Nothing else about the request
 * is read first, and a refusal says nothing of which applications exist.
 */
function guard(
  props: DaemonServerProps,
  req: IncomingMessage,
  api: ApiFamily,
  url: URL,
  website: string | undefined,
): Admission {
  const port = props.port();
  const local = [`127.0.0.1:${port.toString()}`, `localhost:${port.toString()}`];
  const hosts = api === 'agent' ? [...local, `${props.agentHostAddress}:${port.toString()}`] : local;
  const host = hostHeader(req);
  if (host === undefined || !hosts.includes(host) || !targetIsOurs(req, hosts)) return guarded('host_forbidden');
  const origin = originHeader(req);
  const own = [`http://127.0.0.1:${port.toString()}`, `http://localhost:${port.toString()}`];
  if (origin === null || (origin !== undefined && website === undefined && !own.includes(origin)))
    return guarded('origin_forbidden');
  if (website !== undefined && req.method === 'OPTIONS') return guarded({ kind: 'preflight', origin: website });
  if (api === 'other') return guarded({ kind: 'static' });
  if (api === 'v1') return controlCaller(props, req, url, origin, website);
  const token = bearer(req);
  if (token === undefined) return guarded('token_missing');
  // A Map lookup hashes the presented string, so its timing does not reveal how much of a token matched.
  if (!props.supervisor.isAgentToken(token)) return guarded('token_invalid');
  return guarded({ kind: 'agent', token });
}

/**
 * The proof asked for (design 5.8a, S4 step 2), with no credential: `POST /v1/apps/proof` from the website's own origin
 * or with no `Origin`, answered for the website origin configured, never one the request names. The daemon's own page
 * is refused it. Undefined for any other request, and for every request while no website origin is configured: the
 * proof is then no route.
 */
function proofAsked(
  props: DaemonServerProps,
  req: IncomingMessage,
  url: URL,
  origin: string | undefined,
  website: string | undefined,
): Admission | undefined {
  if (req.method !== 'POST' || url.pathname !== Routes.appsProof) return undefined;
  if (website !== undefined) return guarded({ kind: 'proof', origin: website });
  const stage = props.webOrigin();
  if (stage === undefined) return undefined;
  return guarded(origin === undefined ? { kind: 'proof', origin: stage } : 'origin_forbidden');
}

/**
 * A `/v1/` caller: the proof ({@link proofAsked}); from the website's own origin, a page key of that origin or a session
 * code traded on `POST /v1/apps/key` ({@link websiteCaller}); else the main key, the relay's credential (each compared
 * in constant time), a local opening code on `POST /v1/apps/key` alone, traded here, or an application key; anything
 * else, an agent token among them, is refused 401 alike. A local code presented on any other route is not traded, so
 * it is refused and not spent (ruling R11); a website session's code presented to the trade from here is spent
 * ({@link spendSessionCode}, R205). The codes and keys are found by a digest's lookup, whose timing says nothing of
 * how near a guess came.
 */
function controlCaller(
  props: DaemonServerProps,
  req: IncomingMessage,
  url: URL,
  origin: string | undefined,
  website: string | undefined,
): Admission {
  const proof = proofAsked(props, req, url, origin, website);
  if (proof !== undefined) return proof;
  const presented = bearer(req);
  if (presented === undefined) return guarded('credential_missing');
  if (website !== undefined) return websiteCaller(props, req, url, presented, website);
  if (sameSecret(presented, props.credential)) return guarded({ kind: 'control' });
  if (sameSecret(presented, props.relayCredential)) return guarded({ kind: 'relay' });
  if (req.method === 'POST' && url.pathname === Routes.appsKey) {
    const traded = props.appKeys.trade(presented);
    if (traded !== undefined) return guarded({ kind: 'opening', traded });
    spendSessionCode(props, presented);
  }
  // A website session's key works from its own origin alone, asked at every request (chat part 2, T7; R131): the relay's
  // own key with no Origin header. Anywhere else it is no key (apps/key-view.ts).
  const key = props.appKeys.find(presented, origin ?? null);
  return guarded(key === undefined ? 'credential_invalid' : { kind: 'app', key });
}

/**
 * A caller from the website's own origin (design 5.8a, S3 "Direct only"): admitted only with a page key of that origin,
 * or with a website session's code traded on `POST /v1/apps/key` (the session store's trade, never the local one; the
 * code is spent whatever the answer, R131). The main key, the relay's, a local key and the relay's session key are no
 * key from there: 401 as a wrong key is.
 */
function websiteCaller(
  props: DaemonServerProps,
  req: IncomingMessage,
  url: URL,
  presented: string,
  website: string,
): Admission {
  if (req.method === 'POST' && url.pathname === Routes.appsKey) {
    const traded = props.sessionTrade(presented, website);
    if (traded.ok) return guarded({ kind: 'opening', traded: { secret: traded.secret, key: traded.key } });
    return guarded(traded.code === 'busy' ? { kind: 'trade_busy', reason: traded.reason } : 'credential_invalid');
  }
  spendSessionCode(props, presented);
  const key = props.appKeys.find(presented, website);
  return guarded(key?.session === undefined ? 'credential_invalid' : { kind: 'app', key });
}

/**
 * Spends `presented` if it is a website session's opening code shown in a wrong way: to the trade with no `Origin` or
 * the daemon's own, or from the website on another route (R205). It is traded for no origin, which no code is made
 * for, so it is spent as `wrong_origin` and makes no key; anything else presented finds no code and changes nothing.
 * Called only once the `Origin` check has passed, so a foreign origin never has a credential read (R94).
 */
function spendSessionCode(props: DaemonServerProps, presented: string): void {
  props.sessionTrade(presented, null);
}

/** Constant-time comparison; a length mismatch is a mismatch. */
function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function route(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Only .pathname and .searchParams are read below (targetOf). A target that is no URL is the client's error, routed
  // nowhere and logged nowhere.
  const url = targetOf(req);
  if (url === undefined) {
    sendJson(res, 400, { error: 'the request target is no URL' });
    return;
  }
  // String(), not `?? ''`: req.method is undefined only in cases Node itself never produces, and this must render
  // exactly as the old implicit coercion did ("undefined ..."), matching no route, so a request like that still
  // falls through to the 404 that names it, rather than silently becoming " ..." and matching nothing for a
  // different-looking reason.
  const key = `${String(req.method)} ${url.pathname}`;

  const api = apiFamily(url.pathname);
  const caller = await admitted(props, req, res, url, api);
  if (caller === undefined) return;

  if (api === 'other') {
    serveStaticFile(props, req, res, url, key);
    return;
  }

  // The route as the tables name it: a prefix route by its pattern, any other path as itself. Closed by default: an
  // application key reaches only a route its table names (R2; ruling R11), known or not.
  const routeKey = routeKeyOf(String(req.method), url.pathname);
  if (!admits(caller, routeKey)) {
    refuse(props, req, res, url, api, 'forbidden');
    return;
  }
  const session = sessionKeyOf(caller);
  if (session !== undefined && !sessionAdmitted(props, req, res, url, session)) return;

  if (api === 'v1' && props.stopping()) {
    answerStopping(props, res, url, caller, session);
    return;
  }

  try {
    if (await dispatch(props, req, res, url, routeKey, caller)) return;
  } catch (error) {
    if (!refusedAfterAdmission(props, req, res, url, api, caller, error, session)) throw error;
    return;
  }
  if (APP_API.test(url.pathname)) {
    sendFailure(res, { code: 'unknown_operation', message: 'no operation answers this method', retryable: false });
    return;
  }
  sendJson(res, 404, { error: `no route for ${key}` });
}

/** The headers a page of the website may read of an answer (design 5.8a): the failure's mark, the waits, the type. */
const WEBSITE_EXPOSED = 'asha-failure, retry-after, www-authenticate, content-type';

/**
 * What a preflight from the website's own origin is answered with besides its origin (design 5.8a). This is the one
 * place the browsers' measure (the website's direct probe, R70) may change: `access-control-max-age`, and, if a browser
 * is found to ask with `Access-Control-Request-Private-Network`, `access-control-allow-private-network: true` added here.
 * Until then such a preflight gets no such header (tests/unit/daemon-direct-guard.test.ts).
 */
const PREFLIGHT_HEADERS: Readonly<Record<string, string>> = {
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE',
  'access-control-allow-headers': 'authorization, content-type, last-event-id',
  'access-control-max-age': '600',
};

/** The routes a preflight is answered for besides a session key's table: the proof and the trade. */
const PREFLIGHT_ROUTES: ReadonlySet<string> = new Set([`POST ${Routes.appsProof}`, `POST ${Routes.appsKey}`]);

/** Marks every answer to the request as one the website's own origin may read (R94): its exact origin, nothing wider. */
function allowWebsite(res: ServerResponse, website: string): void {
  res.setHeader('access-control-allow-origin', website);
  res.setHeader('vary', 'Origin');
  res.setHeader('access-control-expose-headers', WEBSITE_EXPOSED);
}

/**
 * A browser's preflight from the website's own origin (design 5.8a; R94): 204 with headers alone and no credential read,
 * for a method and route of a session key's table, the proof or the trade; any other is refused 403 with none of them.
 */
function answerPreflight(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  api: ApiFamily,
  website: string,
): void {
  const asked = req.headers['access-control-request-method'];
  const route = asked === undefined ? undefined : routeKeyOf(asked, url.pathname);
  if (route === undefined || !(Object.hasOwn(SESSION_KEY_ROUTES, route) || PREFLIGHT_ROUTES.has(route))) {
    refuse(props, req, res, url, api, 'forbidden');
    return;
  }
  res.writeHead(204, { 'access-control-allow-origin': website, vary: 'Origin', ...PREFLIGHT_HEADERS });
  res.end();
}

const MS_PER_SECOND = 1000;

/**
 * `POST /v1/apps/proof` (design 5.8a, S4 step 2): `{proof, challenge}`, answered by the session's proof for `website`,
 * the origin this server is configured with, and the port it listens on, never values the request names. Past the
 * proof's 60 asks a minute (or the shared limit of the asks naming no proof held), 429 with `retry-after`, the same for
 * either. An ask that is not well formed is 400.
 */
async function answerProof(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  website: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['proof', 'challenge']);
  const { proof, challenge } = body;
  if (typeof proof !== 'string' || typeof challenge !== 'string')
    throw new BadRequest('proof and challenge must be strings');
  const ask: DirectProofAsk = { proof, challenge };
  const answered = props.proofs.answer({ ...ask, origin: website, port: props.port() });
  if (answered.kind === 'malformed') throw new BadRequest('the proof or the challenge is not well formed');
  if (answered.kind === 'limited') {
    const wait = Math.ceil(answered.retryAfterMs / MS_PER_SECOND).toString();
    sendJson(res, 429, { error: 'too many proofs asked; try again later', reason: 'busy' }, { 'retry-after': wait });
    return;
  }
  const answer: DirectProofAnswer = { answer: answered.answer };
  sendJson(res, 200, answer, { 'cache-control': 'no-store' });
}

/**
 * A website session's code that could not be traded for want of room (R131): 503 `busy`, the code spent, so the page
 * asks for a new hand-over. Why is logged, never told.
 */
function answerTradeBusy(props: DaemonServerProps, res: ServerResponse, reason: string): void {
  props.logger.info('http.session_trade_busy', { reason });
  sendJson(
    res,
    503,
    { error: 'no room for another key now; ask for a new hand-over', reason: 'busy' },
    { 'cache-control': 'no-store' },
  );
}

/**
 * The guard's answer to the request (R1, R94): the caller it found, or undefined once the request is answered here: a
 * refusal, the website's preflight, its proof, or its trade refused for want of room. Past the Host check, every answer
 * to the website's own origin says so (allowWebsite), and nobody else's does.
 */
async function admitted(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  api: ApiFamily,
): Promise<Caller | undefined> {
  const website = websiteOf(props, req, api);
  const admission = guard(props, req, api, url, website);
  if (typeof admission !== 'string' && admission.kind === 'preflight') {
    answerPreflight(props, req, res, url, api, admission.origin);
    return undefined;
  }
  if (website !== undefined && admission !== 'host_forbidden') allowWebsite(res, website);
  if (typeof admission === 'string') {
    refuse(props, req, res, url, api, admission);
    return undefined;
  }
  if (admission.kind === 'proof') {
    await answerProof(props, req, res, admission.origin);
    return undefined;
  }
  if (admission.kind === 'trade_busy') {
    answerTradeBusy(props, res, admission.reason);
    return undefined;
  }
  return admission;
}

/** The answer of a stopping daemon to any `/v1` request: in design 5.11's form on an API path, else 503 `stopping`. */
function answerStopping(
  props: DaemonServerProps,
  res: ServerResponse,
  url: URL,
  caller: Caller,
  session: SessionKey | undefined,
): void {
  // A code traded now gives no answer: the key it made goes with it.
  if (caller.kind === 'opening') props.appKeys.end(caller.traded.key.id);
  // An application's API path says so in design 5.11's form (R17), as it says it to a call in flight: 503 for both. A
  // session key is told it in its fixed sentence (R135).
  if (APP_API.test(url.pathname)) {
    sendFailure(res, session === undefined ? STOPPING : sessionFailure(STOPPING, cleaner(props.secrets)));
    return;
  }
  // reason: what tells the CLI a stopping daemon from an absent one (debt-paydown R15).
  const stopping = { error: 'the daemon is stopping', reason: 'stopping' };
  sendJson(res, 503, session === undefined ? stopping : sessionRefusal(503, stopping));
}

/**
 * A request naming an application, channel or user that is not its key's (R2): refused as the guard refuses, before
 * anything is answered or done. A session key is told none of the refusal's own words (R135), and its other refusals
 * are fixed sentences too. Whether `error` was answered so; false for any other error, which the caller throws again.
 */
function refusedAfterAdmission(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  api: ApiFamily,
  caller: Caller,
  error: unknown,
  session: SessionKey | undefined,
): boolean {
  if (refuseForbidden(props, req, res, url, api, caller, error)) return true;
  return session !== undefined && refusedForSession(props, req, res, url, error);
}

/**
 * Answers a {@link Forbidden} as the guard's 403 (its own words only when it is `shown` and the main key or an agent's
 * token asked: the callers named, not the ones left over, so a kind added later is told nothing by default); false for
 * any other error.
 */
function refuseForbidden(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  api: ApiFamily,
  caller: Caller,
  error: unknown,
): boolean {
  if (!(error instanceof Forbidden) || res.headersSent) return false;
  const told = error.shown && (caller.kind === 'control' || caller.kind === 'agent');
  refuse(props, req, res, url, api, 'forbidden', told ? error.message : undefined);
  return true;
}

/**
 * The rules a session key is held to once its route is one of its table's (chat part 2, T7; design 5.8, 5.8a, 5.11):
 * refused `switch_off` while the website's access is off, and `input_off` for anything but `GET` while it is watch only,
 * each in design 5.11's form; then, but on the API path (whose call listens for its key itself, api-route.ts), an answer
 * not yet begun when the key ends is cut (R131: a session that ends between the request finding its key and the answer
 * ends that answer). Whether the request goes on.
 */
function sessionAdmitted(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  key: SessionKey,
): boolean {
  const refused = accessRefusal(props.webAccess(), String(req.method));
  if (refused !== undefined) {
    props.logger.info('http.session_refused', {
      reason: refused.code,
      method: req.method,
      path: loggedPath(props, req, url.pathname),
    });
    sendFailure(res, refused);
    return false;
  }
  if (APP_API.test(url.pathname)) return true;
  if (HELD_WRITE_ROUTES.has(`${String(req.method)} ${url.pathname}`)) holdWebWrite(props, res);
  // A stream has its head and ends itself at the key's end (controlStream); anything else is cut before it is answered.
  const stop = props.appKeys.onEnd(key.id, () => {
    if (!res.headersSent) {
      endedBySession.add(res);
      res.destroy();
    }
  });
  res.once('close', stop);
  return true;
}

/**
 * A client's error under a session key, answered with no word of the server's own (R135): on an API path design 5.11's
 * `bad_request` with its fixed sentence, elsewhere its status with a fixed sentence by its reason. Its own words are
 * logged, where the sentence says they are. False for anything that is no client's error, or after a head has gone.
 */
function refusedForSession(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  error: unknown,
): boolean {
  const refusal = clientRefusal(error);
  if (refusal === undefined || res.headersSent) return false;
  props.logger.info('http.session_refused', {
    status: refusal.status,
    method: req.method,
    path: loggedPath(props, req, url.pathname),
    error,
  });
  if (APP_API.test(url.pathname))
    sendFailure(
      res,
      sessionFailure({ code: 'bad_request', message: refusal.message, retryable: false }, cleaner(props.secrets)),
    );
  else sendJson(res, refusal.status, sessionRefusal(refusal.status, refusal.body));
  return true;
}

/**
 * The handler of `routeKey` for its family's caller, run; false when no table names it (route()'s 404). Every route
 * whose key is an exact "<method> <path>" match is mutually exclusive by construction (each Routes value names a
 * distinct path), and so is each prefix route's pattern, so one lookup replaces what was a chain of sibling `if`s.
 */
async function dispatch(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  routeKey: string,
  caller: Caller,
): Promise<boolean> {
  if (caller.kind === 'agent') {
    const handler = ownEntry(AGENT_ROUTES, routeKey) ?? ownEntry(AGENT_PREFIX_ROUTES, routeKey);
    if (handler === undefined) return false;
    await handler(props, req, res, caller.token, url);
    return true;
  }
  const handler = ownEntry(V1_ROUTES, routeKey) ?? ownEntry(V1_PREFIX_ROUTES, routeKey);
  if (handler === undefined) return false;
  await handler(props, req, res, url, caller);
  return true;
}

/** The entry of `table` for `key`, only one of its own: no inherited property is a route. */
function ownEntry<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * An application's API path (docs/plans/chat.md R8): `/v1/apps/<slug>/api` and anything under it, the slug one
 * segment. Matches "/v1/apps/chat/api/chats/7c1d" and "/v1/apps/chat/api"; rejects "/v1/apps/run" and
 * "/v1/apps/chat/apix" (https://regex101.com/?regex=%5E%2Fv1%2Fapps%2F(%5B%5E%2F%5D%2B)%2Fapi(%3F%3A%2F.*)%3F%24&testString=%2Fv1%2Fapps%2Fchat%2Fapi%2Fchats%2F7c1d%0A%2Fv1%2Fapps%2Frun%0A%2Fv1%2Fapps%2Fchat%2Fapix).
 */
const APP_API = /^\/v1\/apps\/([^/]+)\/api(?:\/.*)?$/;

/** The pattern a prefix route's path is named by in the tables, or undefined for a path no prefix route serves. */
function prefixPattern(path: string): string | undefined {
  if (path.startsWith(`${Routes.approvals}/`)) return `${Routes.approvals}/<id>`;
  if (JOB_CANCEL.test(path)) return `${Routes.jobs}/<id>/cancel`;
  if (path.startsWith(`${Routes.channelFiles}/`)) return RETURNED_FILE_ROUTE;
  if (APP_API.test(path)) return APP_API_ROUTE;
  if (AGENT_API.test(path)) return `${Routes.agentApi}/<id>`;
  if (AGENT_API_EVENTS.test(path)) return `${Routes.agentApi}/<id>/events`;
  const job = AGENT_JOB.exec(path);
  if (job === null) return undefined;
  const action = job[2] === undefined ? '' : `/${job[2]}`;
  return `${Routes.agentJobs}/<id>${action}`;
}

/** A request's route as the tables key it: an exact route as itself, a prefix route by its pattern, else the request. */
function routeKeyOf(method: string, path: string): string {
  const exact = `${method} ${path}`;
  if (Object.hasOwn(V1_ROUTES, exact) || Object.hasOwn(AGENT_ROUTES, exact)) return exact;
  const pattern = prefixPattern(path);
  const prefixed = pattern === undefined ? undefined : `${method} ${pattern}`;
  return prefixed !== undefined && PREFIX_ROUTES.includes(prefixed) ? prefixed : exact;
}

/** The most of a path a log record holds. */
const LOGGED_PATH_CHARS = 200;

/**
 * A run of 64 or more hex digits: the length of every credential, opening code and key the daemon makes, so one of
 * them in a path is redacted whether or not it was presented, a live code or another tab's key among them. Matches
 * the 64 hex of "c0ffee…" (any 64) and a longer run; rejects a returned file's 32-hex id and a job's 16
 * (https://regex101.com/?regex=%5B0-9a-fA-F%5D%7B64%2C%7D&flags=g&testString=%2Fv1%2F0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef%0A%2Fv1%2Fchannel%2Ffiles%2F0123456789abcdef0123456789abcdef).
 */
const SECRET_RUN = /[0-9a-fA-F]{64,}/g;

/** The most times a path is unescaped: a secret written as an escape of an escape of an escape is still found. */
const UNESCAPE_PASSES = 3;

/**
 * `path` with each percent escape of a character `encodeURIComponent` leaves as it is (a letter, a digit, `-_.!~*'()`)
 * written plain, and so the escape of `%` itself (`%25`), until a pass changes nothing or the third: a client may have
 * written a secret's characters as escapes, or as escapes of escapes. Any other escape stays, its hex in upper case as
 * `encodeURIComponent` writes it, so a presented bearer's own encoding is found in it. Never `%2F`: a slash is not plain,
 * and one written into a slug would change which path is cut (loggedPath).
 */
function unescapedPlain(path: string): string {
  let text = path;
  for (let pass = 0; pass < UNESCAPE_PASSES; pass++) {
    const next = text.replaceAll(/%([0-9a-f]{2})/gi, (_escape, hex: string) => {
      const char = String.fromCharCode(Number.parseInt(hex, 16));
      return /^[\w.~!*'()%-]$/.test(char) ? char : `%${hex.toUpperCase()}`;
    });
    if (next === text) return next;
    text = next;
  }
  return text;
}

/**
 * A request's path as a log record names it (design 5.11): the path as routed, never its query, which a log record
 * never holds (a query can carry a user id). Every credential and code is redacted — the main key, the relay's,
 * whatever this request presented, whichever kind it is, and any run of hex as long as a key — before any cut, and
 * whether or not the client wrote some of its characters as percent escapes; then an API path is cut to
 * `/v1/apps/<slug>/api/*`, so nothing of the application's own path, a chat's id among it, is logged; then it is
 * bounded.
 */
function loggedPath(props: DaemonServerProps, req: IncomingMessage, path: string): string {
  const presented = bearer(req);
  // The presented bearer as written, and as a client writes it in a path: `encodeURIComponent`'s escapes, unescapedPlain's own.
  const secrets = [
    props.credential,
    props.relayCredential,
    ...(presented === undefined ? [] : [presented, encodeURIComponent(presented)]),
  ];
  const redacted = secrets
    .reduce((text, secret) => text.replaceAll(secret, '<credential>'), unescapedPlain(path))
    .replaceAll(SECRET_RUN, '<credential>');
  const slug = APP_API.exec(redacted)?.[1];
  if (slug === undefined) return redacted.slice(0, LOGGED_PATH_CHARS);
  // A slug that is none is not named either: it is whatever the caller put there.
  return `${Routes.apps}/${loggedSlug(slug)}/api/*`.slice(0, LOGGED_PATH_CHARS);
}

/** Logs a refusal and answers why, matching REFUSED, or `why` in its place. Extracted from route() to keep it within bound. */
function refuse(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  api: ApiFamily,
  refused: RefusalReason,
  why?: string,
): void {
  props.refusals.record({
    reason: refused,
    api,
    // A server's request always has its method (Node sets it from the request line, as its url).
    method: present(req.method, 'the request method'),
    // Never a credential or a code, even if a caller put one in the path, and bounded (loggedPath).
    path: loggedPath(props, req, url.pathname),
  });
  const [status, generic] = REFUSED[refused];
  // `why`: words the refusal's caller may be told (Forbidden.shown), after the reason's own name.
  const error = why === undefined ? generic : `${refused}: ${why}`;
  // A portal path's refusal carries the portal's headers too: every response of a portal path does (R13).
  const headers = api === 'other' ? portalHeaders('application/json') : { 'content-type': 'application/json' };
  // An application's API path is answered in design 5.11's form, the guard's refusals included (R17).
  if (APP_API.test(url.pathname)) {
    sendFailure(res, { code: status === 401 ? 'unauthenticated' : 'forbidden', message: error, retryable: false });
    return;
  }
  res.writeHead(status, { ...headers, ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}) });
  // An OpenAI-compatible route's refusal is OpenAI's error shape, its code the refusal's reason (R14).
  res.end(JSON.stringify(OPENAI_PATHS.has(url.pathname) ? errorBody(status, refused, error) : { error }));
}

/** The portal's page (R2, R13): only allow-listed files, as read at start, each with the policy; anything else 404. */
function servePortalFile(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  key: string,
): void {
  const file = req.method === 'GET' ? props.portal.file(url.pathname) : undefined;
  if (file === undefined) {
    res.writeHead(404, portalHeaders('application/json'));
    res.end(JSON.stringify({ error: `no route for ${key}` }));
    return;
  }
  res.writeHead(200, { ...portalHeaders(file.contentType), 'content-length': String(file.body.byteLength) });
  res.end(file.body);
}

/** A path no API family names: an application's page and its files (docs/plans/archive/applications.md R56), else the portal's. */
function serveStaticFile(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  key: string,
): void {
  if (url.pathname.startsWith('/apps/')) serveAppFile(props, req, res, url, key);
  else servePortalFile(props, req, res, url, key);
}

/**
 * An application's page, bundle file or shell module (R56): only the files read at start, byte for byte, each with the
 * portal's policy; anything else 404.
 */
function serveAppFile(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  key: string,
): void {
  const file = req.method === 'GET' ? props.apps.file(url.pathname) : undefined;
  if (file === undefined) {
    res.writeHead(404, portalHeaders('application/json'));
    res.end(JSON.stringify({ error: `no route for ${key}` }));
    return;
  }
  res.writeHead(200, { ...portalHeaders(file.contentType), 'content-length': String(file.body.byteLength) });
  res.end(file.body);
}

/** Whether the application `slug` declares an API (docs/plans/chat.md R6); false for none, and for no such application. */
function hasApi(props: DaemonServerProps, slug: string | undefined): boolean {
  return slug !== undefined && props.apps.get(slug)?.application.api !== undefined;
}

/**
 * The user whose messages a caller is held to (R5): an application key of an application with an API, its own; any
 * other caller, the main key and the relay's among them, and a key of an application without an API, none, so it
 * receives everything on its channel.
 */
function heldToUser(props: DaemonServerProps, caller: Caller): string | undefined {
  const key = appKeyOf(caller);
  return key !== undefined && hasApi(props, key.slug) ? key.user : undefined;
}

/**
 * The user a request is for on application `slug`'s channel (R4, R18; ruling R12), `named` being the one it names or
 * undefined for none. An application key's is its own, whatever it names is {@link Forbidden} if another. For an
 * application with an API:
 * - any user named must be a user ID (400 `user: …`, the same on every route that takes one);
 * - the main key's user is this Mac's account, named or not: another named is {@link Forbidden}, shown (403, saying
 *   why), and with none named the account's login name is checked as a default is, 400 naming it when it is no user ID;
 * - the relay's credential, which derives the id from a verified session, must state one: none is 400, never the
 *   Mac account (a shared person's message must not land in the owner's chats).
 * For any other application or channel, what the request names, as before: undefined when it names none.
 */
function userOn(
  props: DaemonServerProps,
  caller: Caller,
  slug: string | undefined,
  named: string | undefined,
): string | undefined {
  const stated = ownUser(caller, named);
  if (caller.kind === 'app' || !hasApi(props, slug)) return stated;
  const problem = stated === undefined ? undefined : userIdProblem(stated, { isDefault: false });
  if (problem !== undefined) throw new BadRequest(`user: ${problem}`);
  if (caller.kind === 'relay') {
    if (stated === undefined) throw new BadRequest('user: the relay must state the user of an application with an API');
    return stated;
  }
  if (stated !== undefined) {
    if (stated !== props.loginUser)
      throw new Forbidden("an application with an API always uses this Mac's account", true);
    return stated;
  }
  const loginProblem = userIdProblem(props.loginUser, { isDefault: true });
  if (loginProblem !== undefined)
    throw new BadRequest(
      `user: this Mac's login name, converted to "${props.loginUser}", cannot be a user ID: ${loginProblem}`,
    );
  return props.loginUser;
}

/**
 * `GET /v1/apps` (R58): for an application key, its own application alone (docs/plans/chat.md, the route table), and the
 * capabilities its key is let use alone: when that application declares an API, the host's list less the files and the
 * licence routes, which a key of an application with an API (a session key's, the licence too) is refused; when it
 * declares none, the host's list less `api.call`, which only an application with an API has. The main key and the
 * relay's own credential are given the host's list.
 */
async function handleApps(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): Promise<void> {
  const host = await props.appRuns.list();
  const key = appKeyOf(caller);
  const listing =
    key === undefined
      ? host
      : { ...host, capabilities: capabilitiesOfKey(key, host.capabilities, hasApi(props, key.slug)) };
  if (key !== undefined && isSessionKey(key)) {
    sendJson(res, 200, sessionApps(listing, key.slug));
    return;
  }
  sendJson(
    res,
    200,
    key === undefined ? listing : { ...listing, apps: listing.apps.filter((a) => a.slug === key.slug) },
  );
}

/** `GET /v1/apps/run?app=` (R59): 404 `unknown_app`, or 409 with the state of one not ready; an application key's own. */
async function handleAppRun(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  const slug = url.searchParams.get('app') ?? '';
  ownApp(caller, slug);
  const session = sessionKeyOf(caller);
  if (session !== undefined) {
    await sessionRun(props, res, session);
    return;
  }
  const answer = await props.appRuns.run(slug, heldToUser(props, caller));
  if ('refused' in answer) {
    sendJson(res, answer.refused.status, answer.refused.body);
    return;
  }
  // An application key's own prompts, held or not sent, and no one else's (chat step 10, R47): any other caller's answer,
  // the relay's among them, is what it was before this step, so the relay reads and passes on nothing new.
  const key = appKeyOf(caller);
  const response: AppRunResponse = key === undefined ? answer : { ...answer, prompts: props.held.of(slug, key.user) };
  sendJson(res, 200, response);
}

/** `GET /v1/apps/run`'s answer to a session key (chat part 2, T7; N5, R122): with its user, and no `files[].id`. */
interface SessionRunResponse extends Omit<AppRunResponse, 'history' | 'user'> {
  readonly history: readonly SessionHistoryMessage[];
  readonly user: string;
}

/**
 * `GET /v1/apps/run` for a session key (R122): the run, the history of the key's own person read by the run alone, and
 * that person's prompts, each built by SessionContent, and the key's user (N5). A refusal is a fixed sentence (R135).
 */
async function sessionRun(props: DaemonServerProps, res: ServerResponse, key: SessionKey): Promise<void> {
  const answer = await props.appRuns.run(key.slug, key.user);
  if ('refused' in answer) {
    sendJson(res, answer.refused.status, sessionRefusal(answer.refused.status, answer.refused.body));
    return;
  }
  const { content, closed } = contentOf(props, { route: Routes.appsRun, channel: answer.run.channel });
  const response: SessionRunResponse = {
    run: content.run(answer.run),
    history: answer.history.flatMap((message) => {
      const built = content.history(message);
      return built === undefined ? [] : [built];
    }),
    prompts: props.held.of(key.slug, key.user).map((prompt) => content.prompt(prompt)),
    user: key.user,
    // The owner's page may take the licence agreement itself (docs/plans/chat.md, "First run on the website").
    ...(mayAgree(key) ? { agree: true as const } : {}),
  };
  closed();
  sendJson(res, 200, response);
}

/** `POST /v1/apps/run` (R60): the closed body `{app}`, an application key's own, then the run's stream. */
async function handleAppRunStart(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): Promise<void> {
  const body = closedBody(await readJson(req), ['app']);
  const slug = nonEmptyString(body, 'app');
  ownApp(caller, slug);
  const app = await props.appRuns.check(slug);
  const key = appKeyOf(caller);
  // A session's start ended before it reached the launch (its key's end, or the website's input taken back, R237).
  if (endedUnder(key, res)) {
    props.logger.info('apps.start_unsent', { app: slug });
    return;
  }
  if ('status' in app) {
    sendJson(res, app.status, key !== undefined && isSessionKey(key) ? sessionRefusal(app.status, app.body) : app.body);
    return;
  }
  const streamRoute = { route: Routes.appsRun, channel: appChannel(app.application.slug) };
  const stream = controlStream<AppRunEvent>(
    props,
    res,
    streamRoute,
    () => undefined,
    key,
    shapedFor(key, () => launchShape(props, streamRoute)),
  );
  // Inside its launch from here: a cut now may come after the team started (R241, R245).
  reachedTeam(res);
  // The launch goes on if the reader hangs up, or its key ends, as `POST /v1/agents`'s does; its writes go nowhere.
  await props.appRuns.start(app, offering(props, caller, stream.write));
  stream.end();
}

/**
 * A licence refusal's agreement (licence-agreement R3), when `event` is one: the event as the launch, conversation and
 * space streams carry it.
 */
function licencesOffered(event: { readonly type: string }): LicencesNotAgreedEvent['agreement'] | undefined {
  return event.type === 'error' && (event as Partial<LicencesNotAgreedEvent>).reason === 'licences_not_agreed'
    ? (event as LicencesNotAgreedEvent).agreement
    : undefined;
}

/**
 * `write`, for an application key's stream: each `licences_not_agreed` it carries is first recorded as offered to that
 * key, the one it may then agree to (docs/plans/chat.md, the route table). Any other caller's is `write` itself.
 */
function offering<E extends { readonly type: string }>(
  props: DaemonServerProps,
  caller: Caller,
  write: (event: E) => void,
): (event: E) => void {
  const key = appKeyOf(caller);
  if (key === undefined) return write;
  return (event) => {
    const agreement = licencesOffered(event);
    if (agreement !== undefined) props.licenceOffers.offer(key, agreement);
    write(event);
  };
}

/**
 * `POST /v1/apps/open` (docs/plans/chat.md R3, R4): the closed body `{app, user?}`, with the main key or the relay's; a
 * one-time opening code for an application the daemon serves and the user named, or this Mac's account when none is.
 * For an application with an API the user is this Mac's account, and only the relay's own credential may name another,
 * which it must ({@link userOn}: another is 403 `forbidden` saying why, none from the relay 400, and no code is made).
 * 404 `unknown_app`; 400 for a user that is no user ID.
 */
async function handleAppsOpen(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): Promise<void> {
  const body = closedBody(await readJson(req), ['app', 'user']);
  const slug = nonEmptyString(body, 'app');
  const named = optionalString(body, 'user');
  // An application with an API has its user checked by userOn, which says more of why it is refused.
  const problem = hasApi(props, slug)
    ? undefined
    : userIdProblem(named ?? props.loginUser, { isDefault: named === undefined });
  if (problem !== undefined) throw new BadRequest(`user: ${problem}`);
  if (props.apps.get(slug) === undefined) {
    sendJson(res, 404, { error: `no application ${JSON.stringify(slug)}`, reason: 'unknown_app' });
    return;
  }
  const user = userOn(props, caller, slug, named) ?? props.loginUser;
  const answer: AppOpenResponse = { code: props.appKeys.openingCode(slug, user) };
  sendJson(res, 200, answer, { 'cache-control': 'no-store' });
}

/**
 * `POST /v1/apps/key` (R3): the application key the guard traded the code for, which only this answer carries, and
 * what it is tied to. admits() lets nothing but a traded code reach it.
 */
function handleAppsKey(
  _props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): void {
  if (caller.kind !== 'opening') throw new Error(`${Routes.appsKey} was reached by a ${caller.kind} caller`);
  const { secret, key } = caller.traded;
  const answer: AppKeyResponse = {
    key: secret,
    app: key.slug,
    user: key.user,
    expiresAt: new Date(key.expiresAt).toISOString(),
  };
  sendJson(res, 200, answer, { 'cache-control': 'no-store' });
}

/** A control-API route handler, as route()'s dispatch table calls it, given the caller the guard found. */
type V1Handler = (
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
) => void | Promise<void>;

/** `POST /v1/stop` (R14): answered first; the stop begins once the answer is on its way, so the page reads it before the server closes. */
function handleStop(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): void {
  const body: StopResponse = { pid: props.pid };
  // A client gone before its answer was sent gets no 202 and begins no stop: it sees the failure and may ask again.
  res.once('finish', () => {
    props.requestStop();
  });
  sendJson(res, 202, body);
}

/** `POST /v1/channel/stop`'s validation, before channelStop()'s stream (R1). */
async function handleChannelStopRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): Promise<void> {
  const body = closedBody(await readJson(req), ['channel', 'source']);
  // Its one await: a session that ends in it stops nothing (R131), as the body's read fails with the response it cut.
  const name = nonEmptyString(body, 'channel');
  ownChannel(caller, name);
  // R255: before anything is cancelled or stopped, a shared person's key is refused.
  ownerOnly(caller);
  if (!NAME_PATTERN.test(name)) throw new BadRequest(`channel must be a channel name (${NAME_PATTERN.toString()})`);
  const source = body['source'];
  if (source !== 'portal' && source !== 'cli') throw new BadRequest('source must be portal or cli');
  // R49: the start of an application's team, and the prompts held for it, are cancelled from the moment this is asked,
  // whether or not an agent is on the channel yet: a start whose roster is still being read launches nothing. Both are
  // asked, never one instead of the other.
  const slug = appOfChannel(name);
  const cancelled = slug !== undefined && cancelStart(props, slug);
  // R1: a channel with no agent, online or launching, and no team's persistence to finalise, has nothing to stop.
  const key = appKeyOf(caller);
  if (!props.supervisor.hasAgentsOn(name)) {
    const nothing = { error: `no agent is on channel "${name}"`, reason: 'unknown_channel' };
    if (cancelled) stoppedBeforeLaunch(props, res, name, key);
    else sendJson(res, 404, key !== undefined && isSessionKey(key) ? sessionRefusal(404, nothing) : nothing);
    return;
  }
  await channelStop(props, res, name, source, key);
}

/** Cancels an application's start and the prompts held for it: whether it cancelled either. */
function cancelStart(props: DaemonServerProps, slug: string): boolean {
  const started = props.appRuns.cancel(slug);
  const held = props.held.stopped(slug);
  return started || held;
}

/**
 * The stop of a channel with nothing launched on it, whose start or held prompts it cancelled (chat step 10, R49):
 * `stopping` and `stopped`, with no agent and no model server in either, the stop's own stream as any stop answers.
 */
function stoppedBeforeLaunch(props: DaemonServerProps, res: ServerResponse, name: string, key?: AppKey): void {
  const streamRoute = { route: Routes.channelStop, channel: name };
  const stream = controlStream<ChannelStopEvent>(
    props,
    res,
    streamRoute,
    () => undefined,
    sessionOnly(key),
    shapedFor(key, () => stopShape(props, streamRoute)),
  );
  stream.write({ type: 'stopping', channel: name, handles: [] });
  stream.write({ type: 'stopped', channel: name, handles: [], modelServers: [] });
  // Not in a finally (controlStream says why).
  stream.end();
}

/** `GET /v1/definitions` (portal-scene-chat R13). */
async function handleDefinitions(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): Promise<void> {
  sendJson(res, 200, await props.definitions());
}

/** `GET /v1/demos` (portal-scene-chat R16). */
async function handleDemos(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): Promise<void> {
  sendJson(res, 200, await props.demos());
}

/** `GET /v1/workflows[?all=1]` (docs/plans/archive/workflows.md R2): the gate's own workflows only when `all=1`. */
async function handleWorkflows(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  sendJson(res, 200, await props.workflows(url.searchParams.get('all') === '1'));
}

/** `GET /v1/telemetry?channel=` (R10). */
function handleTelemetry(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse, url: URL): void {
  const channel = url.searchParams.get('channel') ?? '';
  if (!NAME_PATTERN.test(channel)) throw new BadRequest(`channel must be a channel name (${NAME_PATTERN.toString()})`);
  sendJson(res, 200, props.telemetry(channel));
}

/** `GET /v1/resources` (resource-scheduler R33): the view, read now. */
async function handleResources(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): Promise<void> {
  sendJson(res, 200, await props.resources());
}

/**
 * `GET /v1/models-in-use`: the models the agents need now, as the telemetry sample names them (the web plan
 * cloud-connect-wake-telemetry R28), for `asha --cloud status`. Read only; a model loaded and held by no agent is not in it.
 */
function handleModelsInUse(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): void {
  const body: ModelsInUseResponse = { models: [...props.supervisor.modelsInUse()].sort(byCodeUnit) };
  sendJson(res, 200, body);
}

/** `GET /v1/blackboard?channel=[&since=]` (patterns-phase-4 R1, R2). */
function handleBlackboardRead(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse, url: URL): void {
  // patterns-phase-4 R1, R2: one channel's board, read as the agent route reads it; no channel or board made, nothing logged.
  const name = url.searchParams.get('channel');
  const since = url.searchParams.get('since');
  if (name === null || !NAME_PATTERN.test(name)) {
    sendJson(res, 400, {
      error: 'invalid_arguments',
      detail: `channel must be a channel name (${NAME_PATTERN.toString()})`,
    });
    return;
  }
  if (since !== null && !BLACKBOARD_SINCE.test(since)) {
    sendJson(res, 400, { error: 'invalid_arguments', detail: 'since must be a whole number from 0 to 999999999' });
    return;
  }
  const channel = props.channels.existing(name);
  if (channel === undefined) {
    sendJson(res, 404, { error: `no channel ${name} on this daemon`, reason: 'unknown_channel' });
    return;
  }
  const body: BlackboardReadResponse = props.supervisor.channelBlackboard(channel, since === null ? 0 : Number(since));
  sendJson(res, 200, body);
}

/** `GET /v1/health`: for an application key `{ok: true}` and nothing else (docs/plans/chat.md, the route table). */
function handleHealth(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): void {
  if (caller.kind === 'app') {
    const own: AppHealthResponse = { ok: true };
    sendJson(res, 200, own);
    return;
  }
  const spend = props.supervisor.spend();
  const body: HealthResponse = {
    ok: true,
    pid: props.pid,
    version: props.version,
    build: props.build,
    startedAt: props.startedAt,
    agents: props.supervisor.list(),
    ...(spend.length === 0 ? {} : { spend }),
    ...(props.startedBy === undefined ? {} : { supervisor: props.startedBy }),
  };
  sendJson(res, 200, body);
}

/** `POST /v1/modules/enable` (R18b, R36). */
async function handleModulesEnable(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = closedBody(await readJson(req), ['id', 'conversation', 'day', 'month']);
  const id = nonEmptyString(body, 'id');
  const caps = { conversation: body['conversation'], day: body['day'], month: body['month'] };
  if (!Object.values(caps).every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0))
    throw new BadRequest('conversation, day and month must each be a number of USD, at least 0');
  const enabled = await props.supervisor.enableModule(id, caps as { conversation: number; day: number; month: number });
  if (enabled.ok) sendJson(res, 200, { ok: true });
  else sendJson(res, 409, { error: enabled.detail, reason: enabled.reason });
}

/** An answer of the setup routes (apps/module-setup.ts), sent as it is. */
function sendSetup(res: ServerResponse, answer: SetupAnswer): void {
  sendJson(
    res,
    answer.status,
    answer.body,
    answer.retryAfter === undefined ? {} : { 'retry-after': String(answer.retryAfter) },
  );
}

/** The application a setup route names, `?app=<slug>`, held to an application key's own. */
function setupApp(url: URL, caller: Caller): string {
  const slug = url.searchParams.get('app');
  if (slug === null || slug === '') throw new BadRequest('name the application as ?app=<slug>');
  ownApp(caller, slug);
  return slug;
}

/** `GET /v1/modules/setup?app=` (docs/plans/chat.md, "Capabilities"): the application's optional modules. */
async function handleModulesSetupRead(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  const slug = setupApp(url, caller);
  sendSetup(res, await props.moduleSetup.status(slug, toldSetup(caller)));
}

/** `POST /v1/modules/setup?app=`: the owner's key and limits; a shared person's key is refused before its body is read. */
async function handleModulesSetupSave(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  const slug = setupApp(url, caller);
  ownerOnlySetup(caller);
  sendSetup(res, await props.moduleSetup.save(slug, await readJson(req)));
}

/** `POST /v1/modules/test?app=`: the owner's one test search; a shared person's key is refused before its body is read. */
async function handleModulesTest(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  const slug = setupApp(url, caller);
  ownerOnlySetup(caller);
  sendSetup(res, await props.moduleSetup.test(slug, await readJson(req)));
}

/**
 * `POST /v1/licences` (docs/plans/archive/licence-agreement.md R4): the user's yes to a launch's refusal, its lists and digest
 * sent back. Under `/v1/`, so the control credential alone reaches it (never an agent's run token). 200 with the
 * agreement as it now stands; 409 with the lists to ask again, or R1's line for a file that does not parse; 400 for a
 * body that is not `{how, agreement}`.
 */
async function handleLicences(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  // The relay names the application whose key agrees as `?app=<slug>` (the body is closed): a key names its own alone.
  const named = url.searchParams.get('app');
  if (named !== null) ownApp(caller, named);
  // A server's licences are its owner's to agree to: a shared person's key is refused before its body is read
  // (docs/plans/chat.md, "First run on the website").
  ownerOnlyAgreement(caller);
  const request = await licencesRequestOf(req);
  // An application key agrees only to what its own start or upload showed it: that digest, naming only items it was
  // shown (docs/plans/chat.md, the route table; ruling R16).
  const key = appKeyOf(caller);
  if (key !== undefined && !props.licenceOffers.offered(key, request.agreement))
    throw new Forbidden('an application key agrees only to a licence it was shown');
  // The owner's yes on the website is recorded as the website's, whatever the page sent: the daemon knows where it came
  // from. No other caller may say it is the website's (R283: the two are told apart).
  const session = key !== undefined && isSessionKey(key) ? key : undefined;
  if (session === undefined && request.how === 'website')
    throw new BadRequest('how: website is recorded by the daemon for a website session alone');
  const outcome = await props.supervisor.licences.agree(
    session !== undefined ? { ...request, how: 'website' } : request,
    props.version,
  );
  // Who said yes on the website, for an audit: the session's account, as the relay's own call line names it.
  if (outcome.ok && session !== undefined)
    props.logger.info('licences.website_agreed', {
      cal: session.session.cal,
      app: session.slug,
      digest: request.agreement.digest,
    });
  answerLicences(props, res, key, session !== undefined, outcome);
}

/** `POST /v1/licences`'s body, `{how, agreement}`, checked; a body of any other shape is a BadRequest naming the field. */
async function licencesRequestOf(req: IncomingMessage): Promise<LicencesRequest> {
  try {
    return parseLicencesRequest(await readJson(req));
  } catch (error) {
    if (error instanceof LicencesRequestInvalid) throw new BadRequest(error.message);
    throw error;
  }
}

/** The answer of `POST /v1/licences` to `key` (none for the main key or the relay's), a website session's or not. */
function answerLicences(
  props: DaemonServerProps,
  res: ServerResponse,
  key: AppKey | undefined,
  session: boolean,
  outcome: Awaited<ReturnType<DaemonServerProps['supervisor']['licences']['agree']>>,
): void {
  if (outcome.ok) {
    // A session key is told only that it was saved: the home's file of every yes is not the website's to read.
    sendJson(res, 200, session ? { ok: true } : outcome.file);
    return;
  }
  // The lists to ask again are offered to the key that is to ask them, only when it was shown every item in them: they
  // are built from what the request named (R16).
  if (key !== undefined && outcome.conflict.reason === 'agreement_changed')
    props.licenceOffers.offerAgain(key, outcome.conflict.agreement);
  // A session key is told its fixed sentence and reason (R135); its page starts again, and the start offers the new lists.
  sendJson(res, 409, session ? sessionRefusal(409, outcome.conflict) : outcome.conflict);
}

/** `POST /v1/conversations` (patterns-phase-3 R15, R21, R25; agent-files R3a). */
async function handleConversationsRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): Promise<void> {
  const body = closedBody(await readJson(req), [
    'user',
    'channel',
    'recipe',
    'to',
    'message',
    'attachments',
    'budget',
    'topic',
    'conversation',
    'rungs',
    'thread',
    'key',
    'start',
    'timeZone',
  ]);
  // An application key's own channel, and its own user, filled in when the body leaves it out (R2; ruling R12); it
  // brings nothing online. On an application with an API's channel the user is this Mac's account (R4, step 4).
  const channelName = nonEmptyString(body, 'channel');
  ownChannel(caller, channelName);
  launchesNothing(caller, body);
  const named = userOn(props, caller, appOfChannel(channelName), optionalString(body, 'user'));
  // patterns-phase-3 R25: an answer to the ask a conversation waits on is channel, user, message and conversation only.
  const answers = optionalString(body, 'conversation');
  if (answers !== undefined) {
    // `timeZone` is allowed with an answer and unused: a zone is never a reason to refuse a message (chat-vera R3).
    const extra = Object.keys(body).filter(
      (k) => !['channel', 'user', 'message', 'conversation', 'timeZone'].includes(k),
    );
    const extraDetail = extra.length > 0 ? `: not ${extra.join(', ')}` : '';
    if (extra.length > 0 || named === undefined)
      throw new BadRequest(
        `an answer (conversation) carries channel, user and message, and no other key${extraDetail}`,
      );
  }
  // The whole body is validated before the user is claimed: a claim is released only when the conversation's
  // stream closes, so a body refused after it left its user counted online (debt D46; agent-files R3a).
  const channel = props.channels.get(channelName);
  const recipe = optionalString(body, 'recipe');
  const rungs = launchRungs(body, recipe !== undefined);
  const to = optionalString(body, 'to');
  const text = nonEmptyString(body, 'message');
  // patterns-phase-3 R15: a closed object, at least one key, each in its range; anything else 400, nothing posted.
  const budgetError = body['budget'] === undefined ? undefined : budgetProblem(body['budget']);
  if (budgetError !== undefined) throw new BadRequest(budgetError);
  const budget = body['budget'] as ConversationBudgetRequest | undefined;
  // R21: a topic is a name, and never with `to`, which names the one agent instead.
  const topic = optionalString(body, 'topic');
  if (topic !== undefined && !NAME_PATTERN.test(topic))
    throw new BadRequest(`topic must be a topic name (${NAME_PATTERN.toString()})`);
  if (topic !== undefined && to !== undefined)
    throw new BadRequest('a message goes to a topic or to one agent (to), not both');
  // chat step 9 (R17, R42): the page's label for the conversation, and the key that makes a repeat of its send harmless.
  const thread = optionalLabel(body, 'thread');
  const sendKey = optionalLabel(body, 'key');
  if (sendKey !== undefined && named === undefined) throw new BadRequest('key: a message with a key names its user');
  const start = startOf(body, channelName, sendKey);
  const { zone: timeZone, dropped: droppedZone } = personsTimeZone(body['timeZone']);
  await conversationSent(props, res, channel, caller, body, named, {
    attachmentId: start === undefined ? undefined : optionalString(body, 'attachments'),
    start,
    recipe,
    to,
    text,
    budget,
    topic,
    answers,
    rungs,
    thread,
    sendKey,
    timeZone,
    droppedZone,
  });
}

/** Why a body's `timeZone` was dropped (`zoneProblem`'s reasons). */
type ZoneDropped = NonNullable<ReturnType<typeof zoneProblem>>;

/**
 * A body's `timeZone` (docs/plans/chat-vera.md R3), checked: the zone, or no zone and why it was dropped. Never a refusal and
 * never a log here: the message goes on without it, and `zoneDropped` logs the one `conversation.time_zone_dropped` where the
 * message is posted, so a replay of a send under its key, which posts nothing, logs nothing.
 */
function personsTimeZone(value: unknown): { readonly zone?: string; readonly dropped?: ZoneDropped } {
  if (value === undefined) return {};
  const dropped = zoneProblem(value);
  return dropped === undefined ? { zone: value as string } : { dropped };
}

/** The one `conversation.time_zone_dropped` of a posted message whose zone was dropped: the channel and the reason, never the value. */
function zoneDropped(props: Pick<DaemonServerProps, 'logger'>, channel: string, reason: ZoneDropped | undefined): void {
  if (reason !== undefined) props.logger.info('conversation.time_zone_dropped', { channel, reason });
}

/**
 * A body's `start` (chat step 10, R45): absent, or `true`, and then only on an application's own channel (`app-<slug>`),
 * with the key that makes it one send and none of what names another place for the message: the prompt goes to the
 * team's entry. 400 otherwise, nothing claimed. The refusal names the field and never what was sent in it.
 */
function startOf(
  body: { readonly [key: string]: unknown },
  channelName: string,
  sendKey: string | undefined,
): true | undefined {
  const value = body['start'];
  if (value === undefined) return undefined;
  if (value !== true) throw new BadRequest('start must be true when given');
  if (appOfChannel(channelName) === undefined)
    throw new BadRequest('start: a prompt starts the team of an application, on its own channel (app-<slug>)');
  if (sendKey === undefined) throw new BadRequest('start: a prompt that starts a team names its key');
  const named = ['recipe', 'rungs', 'to', 'topic', 'budget', 'conversation'].filter(
    (field) => body[field] !== undefined,
  );
  if (named.length > 0)
    throw new BadRequest(`start: a prompt goes to the team's entry, so it names no ${named.join(', ')}`);
  return true;
}

/**
 * The rest of `POST /v1/conversations` once its body is valid (chat step 9, R17): a send that names a key asks the memory
 * of the sends first, so a repeat is not refused for an upload its first send used. The first send is held (and forgotten
 * if it ends without posting), a repeat of one that posted is answered with its message, and a repeat of one that is held for
 * a team's start follows the prompt it is (chat step 10, R56); a repeat of any other send that is held waits. A page that
 * has hung up by any of those points claims nothing and sends nothing. A prompt that starts the team is `HeldPrompts`' in
 * the turn its key is held, so nothing below can come between the key and the prompt.
 */
async function conversationSent(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  caller: Caller,
  body: { readonly [key: string]: unknown },
  named: string | undefined,
  request: Omit<ConversationRequest, 'user' | 'attached' | 'key' | 'hold'>,
): Promise<void> {
  const prompt =
    request.start === true
      ? heldRequestOf(
          props,
          channel,
          present(named, 'the user a start names'),
          request,
          sessionKeyOf(caller) !== undefined,
        )
      : undefined;
  const begun =
    request.sendKey === undefined
      ? undefined
      : await claimSend(
          props,
          res,
          channel.name,
          present(named, 'the user a key names'),
          request.sendKey,
          request,
          prompt,
        );
  if (begun === 'gone') return;
  if (begun?.kind === 'follow') {
    await conversationFollowed(
      props,
      res,
      channel,
      caller,
      present(named, 'the user a repeat names'),
      request,
      begun.following,
    );
    return;
  }
  const hold = begun?.kind === 'new' ? begun.hold : undefined;
  try {
    if (begun?.kind === 'posted') {
      const user = channel.claimUser(named);
      conversationRepeated(props, res, channel, user, appKeyOf(caller), { ...begun.message, text: request.text });
      return;
    }
    if (begun?.kind === 'new' && begun.accepted !== undefined) {
      await conversationStarted(
        props,
        res,
        channel,
        caller,
        body,
        present(named, 'the user a start names'),
        present(prompt, 'the prompt a start holds'),
        begun.accepted,
      );
      return;
    }
    // An upload's id: kept, this channel's and this user's, or 400 `upload_gone` with nothing posted (applications R81a, R82).
    const attached = await conversationUpload(props, channel, body, named);
    // The look-up is an await: the page may have hung up in it, and then nothing is claimed or sent for it, and, as in
    // conversation(), the upload it named goes, but on an application's channel, whose page sends the same one again.
    if (res.destroyed || res.writableEnded) {
      if (attached !== undefined && !isAppChannel(channel.name)) void props.uploads.refused(attached);
      return;
    }
    const user = channel.claimUser(named);
    await conversation(props, res, channel, { ...request, user, attached, hold, key: appKeyOf(caller) });
  } finally {
    // The refusal kept for a prompt turned away goes first: it cannot throw, and nothing after it may keep it. A send that
    // posted settled its hold already, and `failed` does nothing; any other way out forgets the key.
    if (begun?.kind === 'new') begun.accepted?.over();
    hold?.failed();
  }
}

/**
 * A send's `thread` or `key` (chat step 9, R42): absent, or a string of 1 to 64 of `A-Z a-z 0-9 _ -`. The refusal names
 * the field and never what was sent in it.
 */
function optionalLabel(body: { readonly [key: string]: unknown }, field: 'thread' | 'key'): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new BadRequest(`${field} must be a string`);
  if (!SEND_LABEL.test(value)) throw new BadRequest(sendLabelProblem(field));
  return value;
}

/** What a send under a key finds: it is the one to send (and holds the key), or its message is already posted. */
type ClaimedSend =
  | {
      readonly kind: 'new';
      readonly hold: SendHold;
      /** The prompt that starts a team, held for it in the turn the key was (chat step 10, R56); none for any other send. */
      readonly accepted: Accepted | undefined;
    }
  | { readonly kind: 'posted'; readonly message: PostedSend }
  /** A prompt is held under this key: the repeat follows it and sends nothing (R56). */
  | { readonly kind: 'follow'; readonly following: Following };

/**
 * A send under `key` (chat step 9, R17): new, or already posted; one that is held for a prompt follows it (chat step 10,
 * R56) and any other that is held waits for the send it joins, then asks again, so it is answered with that message, or
 * sends itself if that send failed. The same key with another text, thread or `to` throws KeyReused (409 `key_reused`, R44),
 * before anything of this request's is claimed. `gone` when the page hung up before it was asked, or while it waited: it
 * claims no hold and no user, and sends nothing.
 *
 * A new send that is a prompt is accepted by `prompt`'s holder in this same turn, with the key's hold already in it, and any
 * new send of an application's key forgets what was remembered of that key's last prompt (R47): no await comes between the
 * key being held and the prompt being the class's.
 */
export async function claimSend(
  props: Pick<DaemonServerProps, 'sends' | 'held'>,
  res: ServerResponse,
  channel: string,
  user: string,
  key: string,
  request: { readonly text: string; readonly thread: string | undefined; readonly to: string | undefined },
  prompt?: HeldRequest,
): Promise<ClaimedSend | 'gone'> {
  // Gone, or refused already as the website's input or switch went (R245): nothing is claimed or sent.
  if (res.destroyed || res.writableEnded) return 'gone';
  const { text, thread, to } = request;
  const begun = props.sends.begin(channel, user, key, text, {
    ...(thread === undefined ? {} : { thread }),
    ...(to === undefined ? {} : { to }),
  });
  const slug = appOfChannel(channel);
  if (begun.kind === 'new') {
    if (prompt === undefined) {
      if (slug !== undefined) props.held.forget(slug, user, key);
      return { kind: 'new', hold: begun.hold, accepted: undefined };
    }
    prompt.hold = begun.hold;
    try {
      return {
        kind: 'new',
        hold: begun.hold,
        accepted: props.held.accept(present(slug, 'the application a prompt names'), prompt),
      };
    } catch (error) {
      // Nothing else holds the key now: its caller was never given the hold to let go.
      begun.hold.failed();
      throw error;
    }
  }
  if (begun.kind === 'posted') return begun;
  const following = slug === undefined ? undefined : props.held.follow(slug, user, key);
  if (following !== undefined) return { kind: 'follow', following };
  await settledOrClosed(res, begun.settled);
  return claimSend(props, res, channel, user, key, request, prompt);
}

/**
 * Waits for `settled`, or until `res` closes, whichever is first (chat step 10, R50): a send under a key held for a
 * prompt may wait as long as the prompt is held, 15 minutes, and a page that hangs up meanwhile is not kept: its wait ends
 * at once, and its listener on the response goes either way, so nothing of it is left in the response, nor in the send it
 * waited for beyond a closure that holds a promise. What `settled` settled with, or `undefined` when the page left first.
 */
export async function settledOrClosed<T>(res: ServerResponse, settled: Promise<T>): Promise<T | undefined> {
  const closed = Promise.withResolvers<undefined>();
  res.once('close', closed.resolve);
  try {
    return await Promise.race([settled, closed.promise]);
  } finally {
    res.off('close', closed.resolve);
  }
}

/**
 * The answer to a repeat of a send already posted (chat step 9, R17): its stream is `posted` with that message, then the
 * conversation's events as any conversation's stream has them, and posts nothing. `message` is the one that was posted,
 * with the text this send repeats.
 */
function conversationRepeated(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  user: { release(): void },
  appKey: AppKey | undefined,
  message: ConversationMessage,
): void {
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const streamRoute = { route: Routes.conversations, channel: channel.name };
  const stream = controlStream<ConversationEvent>(
    props,
    res,
    streamRoute,
    () => {
      unwatch.fn?.();
      user.release();
    },
    appKey,
    shapedFor(appKey, () => saidShape(props, streamRoute)),
  );
  repeatedOn(props, res, channel, stream, unwatch, message);
}

/** The answer to a repeat on a stream already open: `posted` with the message, then the conversation's events. */
function repeatedOn(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  stream: ControlStream<ConversationEvent | StreamError>,
  unwatch: { fn: (() => void) | undefined },
  message: ConversationMessage,
): void {
  if (stream.ended()) return;
  unwatch.fn = channel.watch(message.conversation, stream.write);
  stream.write({ type: 'posted', message, working: channel.working(message.conversation) });
  props.logger.info('conversation.repeated', { channel: channel.name, conversation: message.conversation });
  res.once('close', () => {
    props.logger.info('conversation.closed', { channel: channel.name, conversation: message.conversation });
  });
}

/** `POST /v1/conversations`'s upload (applications R81a). Extracted to keep handleConversationsRoute's complexity in bound. */
async function conversationUpload(
  props: DaemonServerProps,
  channel: Channel,
  body: { readonly [key: string]: unknown },
  user: string | undefined,
): Promise<HeldUpload | undefined> {
  const upload = optionalString(body, 'attachments');
  if (upload === undefined) return undefined;
  const found = await props.uploads.find(channel.name, user, upload);
  if (found === undefined)
    throw new UploadGone(`attachments ${upload} is no file this server keeps of yours for channel ${channel.name}`);
  return found;
}

/** `POST /v1/agents`: launches a recipe or a team without posting a message. */
async function handleAgentsLaunchRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = closedBody(await readJson(req), ['channel', 'recipe', 'team', 'followResent', 'rungs']);
  const channel = props.channels.get(nonEmptyString(body, 'channel'));
  const recipe = optionalString(body, 'recipe');
  const team = optionalString(body, 'team');
  if ((recipe === undefined) === (team === undefined))
    throw new BadRequest('a launch names exactly one of recipe and team');
  const rungs = launchRungs(body, true);
  // agent-persistence R9 (i): only `true`, only from a CLI of this build; without it, the stream is as it always was.
  if (body['followResent'] !== undefined && body['followResent'] !== true)
    throw new BadRequest('followResent must be true when given');
  const follow = body['followResent'] === true;
  if (recipe !== undefined) await launch(props, res, channel, recipe, follow, rungs);
  else await launchTeam(props, res, channel, present(team, 'team'), follow, rungs);
}

/**
 * An application key launches nothing on its channel: a message's or a space's `recipe` or `rungs` from it is
 * {@link Forbidden}, before anything is claimed or started. Its application's team is started by `POST /v1/apps/run`,
 * which names no recipe; the page never sends either (the step 3 security review, round 1).
 */
function launchesNothing(caller: Caller, body: { readonly [key: string]: unknown }): void {
  if (appKeyOf(caller) !== undefined && (body['recipe'] !== undefined || body['rungs'] !== undefined))
    throw new Forbidden('an application key brings no recipe online');
}

/**
 * An application key's files (docs/plans/chat.md, the route table): its own channel's, `channel` when the request
 * names one, and only while its application declares no API, until the files panel (design 8). Any other caller's are
 * as they were.
 */
function ownFiles(props: DaemonServerProps, caller: Caller, channel: string | undefined): void {
  const key = appKeyOf(caller);
  if (key === undefined) return;
  if (hasApi(props, key.slug)) throw new Forbidden('an application with an API has no files routes yet');
  if (channel !== undefined) ownChannel(caller, channel);
}

/** `POST /v1/channel/space` (agent-files R3a). */
async function handleChannelSpaceRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  _url: URL,
  caller: Caller,
): Promise<void> {
  const body = closedBody(await readJson(req), ['channel', 'recipe', 'rungs']);
  const name = nonEmptyString(body, 'channel');
  ownFiles(props, caller, name);
  launchesNothing(caller, body);
  const recipe = optionalString(body, 'recipe');
  const rungs = launchRungs(body, recipe !== undefined);
  await channelSpace(props, res, props.channels.get(name), recipe, rungs, caller);
}

/** `POST /v1/channel/files`: a message's attachments, one upload (agent-files R3a). */
async function handleChannelFilesUpload(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  // A raw body, read as a stream and never passed to readJson (R3a): the manifest's line, then the files' bytes.
  const channel = url.searchParams.get('channel') ?? '';
  ownFiles(props, caller, channel);
  const user = ownUser(caller, url.searchParams.get('user') ?? undefined) ?? '';
  if (!NAME_PATTERN.test(channel)) throw new BadRequest(`channel must be a channel name (${NAME_PATTERN.toString()})`);
  const problem = userIdProblem(user, { isDefault: false });
  if (problem !== undefined) throw new BadRequest(`user: ${problem}`);
  if ((req.headers['content-type'] ?? '') !== 'application/octet-stream')
    throw new BadRequest('an upload is sent as application/octet-stream');
  const result = await props.uploads.take({ channel, user, body: req });
  if (result.ok) {
    sendJson(res, 200, result.answer);
    return;
  }
  sendJson(res, result.status, { error: result.detail, reason: result.reason });
  // A refusal met after the body began to be read: the rest is read and discarded, bounded, so a browser — which
  // reads no answer before it has sent its whole body — reads this one (docs/plans/archive/portal.md R8b); any end but the
  // body's own closes the connection.
  if (result.drain !== undefined) {
    const socket = req.socket;
    let onClose: (() => void) | undefined;
    const closed = socket.destroyed
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          onClose = () => {
            resolve();
          };
          socket.once('close', onClose);
        });
    const outcome = await result.drain(closed);
    // A kept-alive connection may carry more uploads: this drain's listener goes with it.
    if (onClose !== undefined) socket.off('close', onClose);
    if (outcome !== 'ended') socket.destroy();
  }
}

/** `GET /v1/state` (agent-persistence R5). */
async function handleStateList(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body: StateListResponse = props.uploads.listedWith(await props.supervisor.state.list());
  sendJson(res, 200, body);
}

/** `POST /v1/state/reset` (agent-persistence R5, R16). */
async function handleStateResetRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  await stateReset(props, res, await readJson(req));
}

/** `GET /v1/channel?name=`: everything on one channel, streamed; an application key's own, ending with it (R10). */
function handleChannelWatch(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): void {
  const name = url.searchParams.get('name') ?? '';
  ownChannel(caller, name);
  const session = sessionKeyOf(caller);
  if (session !== undefined) {
    watchChannelAs(props, res, props.channels.get(name), session);
    return;
  }
  watchChannel(props, res, props.channels.get(name), appKeyOf(caller), heldToUser(props, caller));
}

/** Every control-API route whose key is an exact match, as dispatch() describes. */
export const V1_ROUTES: Readonly<Record<string, V1Handler>> = {
  [`POST ${Routes.stop}`]: handleStop,
  [`POST ${Routes.portalErrors}`]: portalError,
  [`POST ${Routes.channelStop}`]: handleChannelStopRoute,
  [`GET ${Routes.definitions}`]: handleDefinitions,
  [`GET ${Routes.demos}`]: handleDemos,
  [`GET ${Routes.workflows}`]: handleWorkflows,
  [`GET ${Routes.telemetry}`]: handleTelemetry,
  [`GET ${Routes.resources}`]: handleResources,
  [`GET ${Routes.modelsInUse}`]: handleModelsInUse,
  [`GET ${Routes.blackboard}`]: handleBlackboardRead,
  [`GET ${Routes.health}`]: handleHealth,
  [`POST ${Routes.modulesEnable}`]: handleModulesEnable,
  [`POST ${Routes.licences}`]: handleLicences,
  [`GET ${Routes.modulesSetup}`]: handleModulesSetupRead,
  [`POST ${Routes.modulesSetup}`]: handleModulesSetupSave,
  [`POST ${Routes.modulesTest}`]: handleModulesTest,
  [`POST ${Routes.conversations}`]: handleConversationsRoute,
  [`POST ${Routes.agents}`]: handleAgentsLaunchRoute,
  [`POST ${Routes.channelSpace}`]: handleChannelSpaceRoute,
  [`POST ${Routes.channelFiles}`]: handleChannelFilesUpload,
  [`GET ${Routes.state}`]: handleStateList,
  [`GET ${Routes.notes}`]: handleNotesList,
  [`POST ${Routes.stateReset}`]: handleStateResetRoute,
  [`GET ${Routes.channel}`]: handleChannelWatch,
  [`GET ${Routes.apps}`]: handleApps,
  [`GET ${Routes.appsRun}`]: handleAppRun,
  [`POST ${Routes.appsRun}`]: handleAppRunStart,
  [`POST ${Routes.appsOpen}`]: handleAppsOpen,
  [`POST ${Routes.appsKey}`]: handleAppsKey,
};

/** A returned file's id, the path's last segment, never decoded: an id is 32 hex, and a malformed escape is a 404 (CR-L4). */
function fileIdOf(url: URL): string {
  return url.pathname.slice(Routes.channelFiles.length + 1);
}

/**
 * `GET /v1/channel/files/<id>` (agent-files R12a): for an application key, a file of its own channel's only, while its
 * application has no API (docs/plans/chat.md, the route table); an id nothing knows is its 403 too (ruling R15).
 */
async function handleDownload(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  const id = fileIdOf(url);
  if (appKeyOf(caller) !== undefined) {
    ownFiles(props, caller, undefined);
    // An id nothing knows is refused as another channel's is (ruling R15): a key learns nothing of which ids exist.
    const channel = await props.fileChannel(id);
    if (channel === undefined) throw new Forbidden("an application key reads only its own channel's files");
    ownChannel(caller, channel);
  }
  await download(props, res, id);
}

/** The header the relay states a call's user in: a verified session's, which the relay alone derives. */
const API_USER_HEADER = 'asha-user';

/**
 * `/v1/apps/<slug>/api/…` (docs/plans/chat.md R8; step 7): authenticated, and held to an application key's own slug;
 * then the user it is made for, and the call itself (src/daemon/apps/api-route.ts). The relay states the user in the
 * header `asha-user`, and no other caller may send it (R30), so a header is never ignored.
 */
async function handleAppApi(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  caller: Caller,
): Promise<void> {
  const slug = present(APP_API.exec(url.pathname)?.[1], "the API path's slug");
  ownApp(caller, slug);
  const header = req.headers[API_USER_HEADER];
  // A header sent twice is one value no user id can be, so it is refused as any other that is none.
  const named = Array.isArray(header) ? header.join(', ') : header;
  if (named !== undefined && caller.kind !== 'relay')
    throw new Forbidden('only the relay states the user of a call', true);
  const user = userOn(props, caller, slug, named);
  await serveApiCall(props, req, res, {
    slug,
    rest: url.pathname.slice(`${Routes.apps}/${slug}/api`.length),
    search: url.searchParams,
    caller,
    user,
  });
}

/** `GET` and `POST /v1/approvals/<id>` (extension-modules R12 (b)): the id is the rest of the path. */
async function handleApproval(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  await approvalRoute(props, req, res, url.pathname.slice(Routes.approvals.length + 1));
}

/** `POST /v1/jobs/<id>/cancel` (resource-scheduler R25): the main key's cancel of any channel's job. */
async function handleJobCancel(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const answer = await props.jobs.controlCancel(present(JOB_CANCEL.exec(url.pathname)?.[1], 'the job id'));
  sendJson(res, answer.status, answer.body);
}

/** Every control-API route whose path has a part of its own, by the pattern routeKeyOf() names it with. */
const V1_PREFIX_ROUTES: Readonly<Record<string, V1Handler>> = {
  [`GET ${Routes.approvals}/<id>`]: handleApproval,
  [`POST ${Routes.approvals}/<id>`]: handleApproval,
  [`POST ${Routes.jobs}/<id>/cancel`]: handleJobCancel,
  // A returned file's own routes, by method (files-tab-redesign R4; agent-files R12a; files-delete-rename R14).
  [`HEAD ${RETURNED_FILE_ROUTE}`]: (props, _req, res, url) => held(props, res, fileIdOf(url)),
  [`GET ${RETURNED_FILE_ROUTE}`]: handleDownload,
  [`DELETE ${RETURNED_FILE_ROUTE}`]: (props, _req, res, url) => deleteFile(props, res, fileIdOf(url)),
  [`GET ${APP_API_ROUTE}`]: handleAppApi,
  [`POST ${APP_API_ROUTE}`]: handleAppApi,
  [`PATCH ${APP_API_ROUTE}`]: handleAppApi,
  [`DELETE ${APP_API_ROUTE}`]: handleAppApi,
};

/** An agent-API route handler, as dispatch() calls it, given the agent caller's token: `req` and `url` for those that need them. */
type AgentHandler = (
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  url: URL,
) => void | Promise<void>;

/** `GET /agent/v1/channel?name=`: the agent's long-lived channel stream. */
function handleAgentChannel(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  token: string,
  url: URL,
): void {
  agentStream(props, res, token, url.searchParams.get('name') ?? '');
}

/** `POST /agent/v1/channel/messages` (patterns-phase-3 R23, R24; agent-files R12). */
async function handleAgentMessages(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['conversation', 'kind', 'text', 'to', 'files', 'asks']);
  const kind = body['kind'];
  if (kind !== 'internal' && kind !== 'output' && kind !== 'status') {
    throw new BadRequest('kind must be "internal", "output" or "status"');
  }
  const to = optionalString(body, 'to');
  const conversation = optionalString(body, 'conversation');
  if (conversation === undefined && kind !== 'status') throw new BadRequest('conversation must be a non-empty string');
  // A post in a conversation names the agent's post span, in the conversation's trace (R2a).
  const parent = conversation === undefined ? undefined : traceparent(req, traceIdFor(conversation));
  // ask_user (patterns-phase-3 R23, R24): only `true`, on an output, which takes no "to" and no files.
  if (
    body['asks'] !== undefined &&
    (body['asks'] !== true || kind !== 'output' || to !== undefined || body['files'] !== undefined)
  ) {
    throw new BadRequest('asks must be true, on an output with neither "to" nor files');
  }
  if (body['files'] !== undefined) {
    await handleAgentMessagesWithFiles(props, res, token, body, kind, to, conversation, parent);
    return;
  }
  const message = props.supervisor.post(
    token,
    {
      kind,
      text: nonEmptyString(body, 'text'),
      ...(conversation === undefined ? {} : { conversation }),
      ...(to === undefined ? {} : { to }),
      ...(body['asks'] === true ? { asks: true as const } : {}),
    },
    parent?.spanId,
  );
  sendJson(res, 200, { message });
}

/**
 * reply_with_files (agent-files R12): an output's files, copied out and checked; a refusal is 409, nothing posted.
 * Extracted from handleAgentMessages to keep its cognitive complexity within bound.
 */
async function handleAgentMessagesWithFiles(
  props: DaemonServerProps,
  res: ServerResponse,
  token: string,
  body: { readonly [key: string]: unknown },
  kind: 'internal' | 'output' | 'status',
  to: string | undefined,
  conversation: string | undefined,
  parent: TraceParent | undefined,
): Promise<void> {
  const files = body['files'];
  if (kind !== 'output' || to !== undefined) throw new BadRequest('files come only on an output, which takes no "to"');
  if (!Array.isArray(files) || !files.every((f) => typeof f === 'string' && f.length > 0 && f.length <= 4_096))
    throw new BadRequest('files must be a list of paths in /channel');
  const posted = await props.supervisor.postWithFiles(
    token,
    {
      conversation: present(conversation, 'conversation (kind=output)'),
      text: nonEmptyString(body, 'text'),
      files: files as string[],
    },
    present(parent, 'traceparent (kind=output)').spanId,
  );
  if (!posted.ok) {
    // `returned_full` (docs/plans/archive/film-crew.md R32a): no file of the reply is at fault — the channel's allowance is.
    const full = posted.reason === 'returned_full';
    sendJson(res, 409, {
      error: full ? `returned_full: ${posted.rule}` : `file refused: ${posted.file}: ${posted.rule}`,
      reason: full ? 'returned_full' : 'file_refused',
      file: posted.file,
      rule: posted.rule,
    });
    return;
  }
  sendJson(res, 200, { message: posted.message });
}

/** `POST /agent/v1/channel/ack`. */
async function handleAgentAck(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['deliveryId']);
  props.supervisor.ack(token, nonEmptyString(body, 'deliveryId'));
  sendJson(res, 200, { ok: true });
}

/**
 * `POST /agent/v1/state/save` (docs/plans/chat.md, step 11; R51): answered 200 once a checkpoint that began after the
 * request is promoted. A failed checkpoint is 503 `{error, reason, retryable: true}` with the failure's word; an agent
 * being stopped or gone is 503 with `reason` `stopping` or `left` and `retryable: false`; an agent that persists
 * nothing is the usual 400. The body is `{}`.
 */
async function handleAgentStateSave(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  closedBody(await readJson(req), []);
  try {
    await props.supervisor.saveState(token);
  } catch (error) {
    if (!(error instanceof StateSaveFailed || error instanceof StateSaveEnded)) throw error;
    sendJson(res, 503, { error: error.message, reason: error.reason, retryable: error.retryable });
    return;
  }
  sendJson(res, 200, { ok: true });
}

/**
 * `POST /agent/v1/channel/erase-thread` (docs/plans/chat.md, step 11; R14, R53, R54, R55): one user's thread erased from
 * everywhere the daemon keeps it: the agent's own channel's transcripts and its persisted agents' records of unsaved
 * deliveries (R61). An agent that holds no call or delivery of that user is 403 and nothing is read; a file or a record that
 * could not be erased is 500 `erase_failed`, after the others are done. Neither answer names the user or the thread.
 */
async function handleAgentEraseThread(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['user', 'thread']);
  const user = nonEmptyString(body, 'user');
  const thread = optionalLabel(body, 'thread');
  if (thread === undefined) throw new BadRequest('thread must be a string');
  try {
    sendJson(res, 200, { ok: true, ...(await props.supervisor.eraseThread(token, user, thread)) });
  } catch (error) {
    if (error instanceof AgentRequestForbidden) throw new Forbidden(error.message, true);
    if (!(error instanceof ThreadEraseFailed || error instanceof ThreadEraseIncomplete)) throw error;
    sendJson(res, 500, { error: error.message, reason: 'erase_failed' });
  }
}

/** `POST /agent/v1/channel/calls` (agent-calls R2). */
async function handleAgentCalls(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['delivery', 'requests']);
  const delivery = nonEmptyString(body, 'delivery');
  const requests = callRequests(body['requests']);
  // The conversation comes from the delivery the caller holds; the traceparent must be in its trace (R2).
  const parent = traceparent(req, traceIdFor(props.supervisor.heldConversation(token, delivery)));
  const answer: ConsultResponse = props.supervisor.consult(token, delivery, requests, parent.spanId);
  sendJson(res, 200, answer);
}

/** `POST /agent/v1/channel/calls/answer` (agent-calls R5). */
async function handleAgentCallAnswer(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['delivery', 'text', 'pass']);
  const delivery = nonEmptyString(body, 'delivery');
  const answer = callAnswer(body);
  traceparent(req, traceIdFor(props.supervisor.heldConversation(token, delivery)));
  const posted: CallAnswerResponse = { message: props.supervisor.answerCall(token, delivery, answer) };
  sendJson(res, 200, posted);
}

/** `POST /agent/v1/agents` (patterns-phase-3 R30): an agent launches a recipe its grant names, for the delivery it holds. */
async function handleAgentLaunch(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['delivery', 'recipe']);
  const request = { delivery: nonEmptyString(body, 'delivery'), recipe: nonEmptyString(body, 'recipe') };
  if (props.stopping()) {
    sendJson(res, 503, { error: 'the daemon is stopping', reason: 'stopping' });
    return;
  }
  // The caller's request closing before the answer (its SDK's bound passed) abandons the launch.
  const abandon = new AbortController();
  const closed = (): void => {
    if (!res.writableEnded) abandon.abort();
  };
  res.once('close', closed);
  const outcome = await props.supervisor.launchFor(token, request, abandon.signal);
  res.off('close', closed);
  if (outcome.ok) {
    const answer: AgentLaunchResponse = { handle: outcome.handle };
    sendJson(res, 200, answer);
  } else if (outcome.reason === 'stopping') sendJson(res, 503, { error: outcome.detail, reason: 'stopping' });
  // Its caller is gone: there is nobody to answer.
  else if (outcome.reason !== 'abandoned')
    sendJson(res, 409, { error: `${outcome.reason}: ${outcome.detail}`, reason: outcome.reason });
}

/**
 * `POST /agent/v1/channel/allowance` (docs/plans/archive/film-crew.md R32): a production sizes its allowance. The body is
 * `{conversation, units}`; an unknown unit, or a count that is not a non-negative whole number, is refused 400 naming
 * the figure, as is a caller whose team declares no allowance or that holds no delivery in the conversation.
 */
async function handleAgentAllowance(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['conversation', 'units']);
  const units = body['units'];
  // Its shape alone: which units it may name, and each count, is the allowance's to rule (unitCountsProblem).
  if (typeof units !== 'object' || units === null || Array.isArray(units))
    throw new BadRequest('units must be an object {<unit>: <count>}');
  const request = {
    conversation: nonEmptyString(body, 'conversation'),
    units: units as Readonly<Record<string, number>>,
  };
  const answer = await unlessSpaceBusy(res, () => props.supervisor.size(token, request));
  if (answer !== undefined) sendJson(res, 200, answer satisfies SizeResponse);
}

/**
 * The answer of a call that reads a channel space's usage (R32), or undefined once a busy space has been answered: a
 * lock that stayed held past the daemon's wait is expected — a return, an upload or a write-back held it — so it is
 * data, 503 `space_busy`, and the caller tries again; never the 500 of a defect.
 */
async function unlessSpaceBusy<T>(res: ServerResponse, read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof SpaceBusy)) throw error;
    sendJson(res, 503, { error: error.message, reason: 'space_busy' });
    return undefined;
  }
}

/** `GET /agent/v1/channel/space` (R32, R32b): the caller's channel space as its listing finds it, and colima's disk. */
async function handleAgentSpace(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const answer = await unlessSpaceBusy(res, () => props.supervisor.space(token));
  if (answer !== undefined) sendJson(res, 200, answer satisfies SpaceResponse);
}

/**
 * `POST /agent/v1/channel/resume` (docs/plans/archive/film-crew.md R29a): a team's entry member says whether a relaunch resumes
 * it. The body is `{conversation, resume}`; anything but that member's token, in a conversation it holds a delivery
 * in, is refused 400 naming the rule.
 */
async function handleAgentResume(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = closedBody(await readJson(req), ['conversation', 'resume']);
  const resume = body['resume'];
  if (typeof resume !== 'boolean') throw new BadRequest('resume must be true or false');
  await props.supervisor.resume(token, { conversation: nonEmptyString(body, 'conversation'), resume });
  sendJson(res, 200, { ok: true });
}

/** `GET /agent/v1/channel/agents`. */
function handleAgentRoster(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse, token: string): void {
  const body: RosterResponse = { agents: props.supervisor.roster(token) };
  sendJson(res, 200, body);
}

/** `POST /agent/v1/model/chat` (model-streaming R2). */
async function handleAgentChat(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = await readJson(req);
  // The agent hanging up before the answer (its own bound passed) ends the model server's request too (model-streaming R2).
  const closed = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) closed.abort();
  });
  sendJson(res, 200, await props.supervisor.chat(token, body, traceparent(req), closed.signal));
}

/**
 * `POST /agent/v1/chat/completions` (docs/plans/archive/openai-compatible-endpoint.md R1–R19): an OpenAI chat completion,
 * translated into `/agent/v1/model/chat`'s body and handed to the same supervisor call (R2), in R18's order — the
 * body, the `traceparent`'s form, the agent online, the subset; then `chatCall`'s own checks. Answered as
 * `chat.completion`, or streamed as `chat.completion.chunk` events when it asks (R13).
 */
async function handleAgentChatCompletions(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = await readJson(req);
  const parent = traceparent(req);
  const bounds = props.supervisor.chatBounds(token);
  // The agent hanging up before the answer ends the model server's request too, as on /model/chat (R13).
  const closed = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) closed.abort();
  });
  await serveChatCompletion(
    { logger: props.logger, now: () => Date.now(), every: intervalEvery },
    (chatBody, signal, onOutput, reasoningDropped) =>
      props.supervisor.chatCall(token, chatBody, parent, signal, onOutput, reasoningDropped),
    bounds,
    body,
    routeAnswer(res),
    closed.signal,
  );
}

/** A chat completion's answer over the route's response: written only while the agent can read (R13). */
function routeAnswer(res: ServerResponse): ChatAnswer {
  return {
    json: (status, body, headers) => {
      sendJson(res, status, body, headers);
    },
    head: () => {
      res.writeHead(200, { 'content-type': SSE_CONTENT_TYPE, 'cache-control': 'no-store' });
      // Sent now, not with the first write: the head goes before the model call begins (R20).
      res.flushHeaders();
    },
    write: (text) => {
      res.write(text);
    },
    end: () => {
      res.end();
    },
    open: () => !res.destroyed && !res.writableEnded,
  };
}

/** `GET /agent/v1/models` (R15): the calling agent's chat model, alone; no `traceparent`. */
function handleAgentModels(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse, token: string): void {
  sendJson(res, 200, modelsBody(props.supervisor.chatBounds(token).model));
}

/** Aborted when `res` closes before its answer has ended: the agent's request closed (coding-agent R12, R16). */
function closedBeforeAnswer(res: ServerResponse): AbortSignal {
  const closed = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) closed.abort();
  });
  return closed.signal;
}

/**
 * `POST /agent/v1/repo/copy-in` (coding-agent R12): no body; the delivery its traceparent names. JSON once its work
 * ends, a refusal at 200; a traceparent that does not parse is a 400.
 */
async function handleAgentRepoCopyIn(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const parent = traceparent(req);
  sendJson(res, 200, await props.repo.copyIn(token, parent, closedBeforeAnswer(res)));
}

/** `POST /agent/v1/repo/copy-out` (coding-agent R20, R24): its body checked by the work; JSON as the copy-in's. */
async function handleAgentRepoCopyOut(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const parent = traceparent(req);
  const body = await readJson(req);
  sendJson(res, 200, await props.repo.copyOut(token, parent, body, closedBeforeAnswer(res)));
}

/**
 * `POST /agent/v1/workspace/install` (coding-team R36): its JSON body checked by the work; JSON once both stages end,
 * a refusal at 200; a body that is not JSON is a 400.
 */
async function handleAgentWorkspaceInstall(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = await readJson(req);
  sendJson(res, 200, await props.install.install(token, body));
}

/** `POST /agent/v1/modules/call` (extension-modules R8): one JSON answer, never a stream. */
async function handleAgentModuleCall(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  // extension-modules R8: one JSON answer, never a stream; a body that does not parse is bad_request.
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (!(error instanceof BadRequest)) throw error;
    sendJson(res, 400, { error: error.message, reason: 'bad_request' });
    return;
  }
  const answer = await props.supervisor.moduleCall(token, body, traceparent(req));
  sendJson(res, answer.status, answer.body);
}

/** `POST /agent/v1/model/embed`. */
async function handleAgentEmbed(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const body = await readJson(req);
  sendJson(res, 200, await props.supervisor.embed(token, body, traceparent(req)));
}

/** `GET /agent/v1/blackboard[?since=]` (agent-tools R10). */
function handleAgentBlackboardRead(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  token: string,
  url: URL,
): void {
  const since = url.searchParams.get('since');
  if (since !== null && !BLACKBOARD_SINCE.test(since)) {
    sendJson(res, BLACKBOARD_REFUSALS.invalid_arguments, { error: 'invalid_arguments' });
    return;
  }
  const body: BlackboardReadResponse = props.supervisor.blackboardRead(token, since === null ? 0 : Number(since));
  sendJson(res, 200, body);
}

/** `POST /agent/v1/blackboard` (agent-tools R10). */
async function handleAgentBlackboardPost(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  // Any body but {text: string} is the wire contract's invalid_arguments, never the generic 400.
  let text: unknown;
  try {
    const body = closedBody(await readJson(req), ['text']);
    text = body['text'];
  } catch (error) {
    if (!(error instanceof BadRequest)) throw error;
    text = undefined;
  }
  const posted =
    typeof text === 'string'
      ? props.supervisor.blackboardPost(token, text)
      : ({ ok: false, reason: 'invalid_arguments' } as const);
  if (posted.ok) {
    const body: BlackboardPostResponse = { entry: posted.entry };
    sendJson(res, 200, body);
  } else {
    sendJson(res, BLACKBOARD_REFUSALS[posted.reason], { error: posted.reason });
  }
}

/**
 * `POST /agent/v1/notes/read` and `/write` (docs/plans/archive/team-notes.md R6): the supervisor's answer at 200, or its refusal
 * at NOTES_REFUSALS[reason] as `{error, detail}`, as the blackboard's are; a body that does not parse is the service's
 * `invalid_arguments` (`body: <the parser's message>`), never the generic 400.
 */
async function handleAgentNotes(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  route: 'read' | 'write',
): Promise<void> {
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (!(error instanceof BadRequest)) throw error;
    body = new NotesBodyUnparsed(error.message);
  }
  const answer: NotesAnswer<unknown> =
    route === 'read' ? await props.supervisor.notesRead(token, body) : await props.supervisor.notesWrite(token, body);
  if (answer.ok) sendJson(res, 200, answer.value);
  else {
    const refused: NotesRefused = { error: answer.reason, detail: answer.detail };
    sendJson(res, NOTES_REFUSALS[answer.reason], refused);
  }
}

/** `GET /v1/notes?team=&kind=&channel=&user=` (team-notes R17): each argument checked before any path is formed. */
async function handleNotesList(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const arg = (name: string): string | undefined => url.searchParams.get(name) ?? undefined;
  const query = { team: arg('team'), kind: arg('kind'), channel: arg('channel'), user: arg('user') };
  const problem = notesQueryProblem(query);
  if (problem !== undefined) throw new BadRequest(problem);
  sendJson(
    res,
    200,
    await props.supervisor.notesList({
      team: present(query.team, 'team, checked by notesQueryProblem'),
      ...(query.kind === undefined ? {} : { kind: query.kind }),
      ...(query.channel === undefined ? {} : { channel: query.channel }),
      ...(query.user === undefined ? {} : { user: query.user }),
    }),
  );
}

/** `POST /agent/v1/traces` (otel-traces R9). */
async function handleAgentTraces(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  const spans = parseOtlpTraces(await readTraces(req));
  const answer = receiveSpans({
    spans,
    scope: props.supervisor.traceScope(token),
    writer: props.traces,
    logger: props.logger,
  });
  sendJson(res, answer.status, answer.body);
}

/** Every agent-API route whose key is an exact match, as dispatch() describes: the guard admitted the token, live. */
export const AGENT_ROUTES: Readonly<Record<string, AgentHandler>> = {
  [`GET ${Routes.agentChannel}`]: handleAgentChannel,
  [`POST ${Routes.agentMessages}`]: handleAgentMessages,
  [`POST ${Routes.agentAck}`]: handleAgentAck,
  [`POST ${Routes.agentStateSave}`]: handleAgentStateSave,
  [`POST ${Routes.agentEraseThread}`]: handleAgentEraseThread,
  [`POST ${Routes.agentCalls}`]: handleAgentCalls,
  [`POST ${Routes.agentCallAnswer}`]: handleAgentCallAnswer,
  [`POST ${Routes.agentLaunch}`]: handleAgentLaunch,
  [`GET ${Routes.agentRoster}`]: handleAgentRoster,
  [`POST ${Routes.agentAllowance}`]: handleAgentAllowance,
  [`GET ${Routes.agentSpace}`]: handleAgentSpace,
  [`POST ${Routes.agentResume}`]: handleAgentResume,
  [`POST ${Routes.agentChat}`]: handleAgentChat,
  [`POST ${Routes.agentChatCompletions}`]: handleAgentChatCompletions,
  [`GET ${Routes.agentModels}`]: handleAgentModels,
  [`POST ${Routes.agentRepoCopyIn}`]: handleAgentRepoCopyIn,
  [`POST ${Routes.agentRepoCopyOut}`]: handleAgentRepoCopyOut,
  [`POST ${Routes.agentWorkspaceInstall}`]: handleAgentWorkspaceInstall,
  [`POST ${Routes.agentModuleCall}`]: handleAgentModuleCall,
  [`POST ${Routes.agentEmbed}`]: handleAgentEmbed,
  [`GET ${Routes.agentBlackboard}`]: handleAgentBlackboardRead,
  [`POST ${Routes.agentBlackboard}`]: handleAgentBlackboardPost,
  [`POST ${Routes.agentNotesRead}`]: (props, req, res, token) => handleAgentNotes(props, req, res, token, 'read'),
  [`POST ${Routes.agentNotesWrite}`]: (props, req, res, token) => handleAgentNotes(props, req, res, token, 'write'),
  [`POST ${Routes.agentTraces}`]: handleAgentTraces,
  [`POST ${Routes.agentRunModels}`]: (props, req, res, token) => agentRunModel(props, req, res, token, 'post'),
  [`DELETE ${Routes.agentRunModels}`]: (props, req, res, token) => agentRunModel(props, req, res, token, 'delete'),
  [`POST ${Routes.agentDatasetsStage}`]: (props, req, res, token) => agentDataset(props, req, res, token, 'stage'),
  [`POST ${Routes.agentDatasetsSearch}`]: (props, req, res, token) => agentDataset(props, req, res, token, 'search'),
  [`POST ${Routes.agentJobs}`]: agentJobStart,
};

/**
 * The control cancel's path, `/v1/jobs/<id>/cancel`, its id taken as any one path segment: the service answers an id
 * that names no job `job_unknown`. Matches "/v1/jobs/9f3c2a7b1d4e5f60/cancel", not "/v1/jobs/9f3c/x/cancel"
 * (https://regex101.com/?regex=%5E%2Fv1%2Fjobs%2F(%5B%5E%2F%5D%2B)%2Fcancel%24&testString=%2Fv1%2Fjobs%2F9f3c2a7b1d4e5f60%2Fcancel%0A%2Fv1%2Fjobs%2F9f3c%2Fx%2Fcancel).
 */
const JOB_CANCEL = /^\/v1\/jobs\/([^/]+)\/cancel$/;

/**
 * An agent's jobs path, `/agent/v1/jobs/<id>` and `/agent/v1/jobs/<id>/<cancel|collect|discard>`: the id one path
 * segment, the action the second when there is one. Matches "/agent/v1/jobs/9f3c2a7b1d4e5f60/collect", not
 * "/agent/v1/jobs/9f3c/discard/x"
 * (https://regex101.com/?regex=%5E%2Fagent%2Fv1%2Fjobs%2F(%5B%5E%2F%5D%2B)(%3F%3A%2F(cancel%7Ccollect%7Cdiscard))%3F%24&testString=%2Fagent%2Fv1%2Fjobs%2F9f3c2a7b1d4e5f60%2Fcollect%0A%2Fagent%2Fv1%2Fjobs%2F9f3c%2Fdiscard%2Fx).
 */
const AGENT_JOB = /^\/agent\/v1\/jobs\/([^/]+)(?:\/(cancel|collect|discard))?$/;

/**
 * An agent's answer to an API call, `/agent/v1/api/<id>`: the id one path segment. Matches
 * "/agent/v1/api/7c1d0e9a4b2f4c3d8e6a5b1c0d9e8f7a", not "/agent/v1/api/7c1d/events"
 * (https://regex101.com/?regex=%5E%2Fagent%2Fv1%2Fapi%2F(%5B%5E%2F%5D%2B)%24&testString=%2Fagent%2Fv1%2Fapi%2F7c1d0e9a4b2f4c3d8e6a5b1c0d9e8f7a%0A%2Fagent%2Fv1%2Fapi%2F7c1d%2Fevents).
 */
const AGENT_API = /^\/agent\/v1\/api\/([^/]+)$/;

/**
 * An agent's batch of a stream's events, `/agent/v1/api/<id>/events` (step 8). Matches
 * "/agent/v1/api/7c1d0e9a4b2f4c3d8e6a5b1c0d9e8f7a/events", not "/agent/v1/api/7c1d" or "/agent/v1/api/7c1d/events/x"
 * (https://regex101.com/?regex=%5E%2Fagent%2Fv1%2Fapi%2F(%5B%5E%2F%5D%2B)%2Fevents%24&testString=%2Fagent%2Fv1%2Fapi%2F7c1d0e9a4b2f4c3d8e6a5b1c0d9e8f7a%2Fevents%0A%2Fagent%2Fv1%2Fapi%2F7c1d%0A%2Fagent%2Fv1%2Fapi%2F7c1d%2Fevents%2Fx).
 */
const AGENT_API_EVENTS = /^\/agent\/v1\/api\/([^/]+)\/events$/;

/**
 * `POST /agent/v1/jobs` (docs/plans/archive/resource-scheduler.md R16): the body read (400 for one that does not parse), the
 * grant and the arguments checked by the supervisor, then the job service's start; every answer as JSON at its status.
 */
async function agentJobStart(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
): Promise<void> {
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (!(error instanceof BadRequest)) throw error;
    sendJson(res, 400, { error: error.message, reason: 'bad_request' });
    return;
  }
  // R16's own bound, from the body's arrival: the grant, the arguments, the admission and the record within it.
  const answer = await boundedJobStart(props.logger, jobStartNames(body), async (bound) => {
    const request = await props.supervisor.jobStart(token, body);
    if (!('prepared' in request)) return request;
    return props.jobs.start(request.prepared, bound);
  });
  sendJson(res, answer.status, answer.body);
}

/**
 * `POST` and `DELETE /agent/v1/run-models` (docs/plans/archive/model-training-team.md R33): the body read (400 for one that
 * does not parse), the caller named by the supervisor, then the service's answer, every one as JSON at 200.
 */
async function agentRunModel(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  action: 'post' | 'delete',
): Promise<void> {
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (!(error instanceof BadRequest)) throw error;
    sendJson(res, 400, { error: error.message, reason: 'bad_request' });
    return;
  }
  const caller = await props.supervisor.runModelCaller(token);
  sendJson(res, 200, await props.runModels[action](caller, body));
}

/**
 * `POST /agent/v1/datasets/stage` and `/search` (docs/plans/archive/model-training-team.md R20): the body read (400 for one
 * that does not parse), the caller named by the supervisor, then the stage's or the search's answer, every one as JSON
 * at 200.
 */
async function agentDataset(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  token: string,
  action: 'stage' | 'search',
): Promise<void> {
  let body: unknown;
  try {
    body = await readJson(req);
  } catch (error) {
    if (!(error instanceof BadRequest)) throw error;
    sendJson(res, 400, { error: error.message, reason: 'bad_request' });
    return;
  }
  const caller = await props.supervisor.datasetCaller(token);
  sendJson(res, 200, await props.datasets[action](caller, body));
}

/**
 * An agent's job route's answer (docs/plans/archive/resource-scheduler.md R24, R25, R29, R30): `answer` asked for the
 * caller the token names and the job the path's id names, then sent as JSON at its status.
 */
async function agentJob(
  props: DaemonServerProps,
  res: ServerResponse,
  token: string,
  url: URL,
  answer: (caller: ReturnType<AgentSupervisor['jobCaller']>, id: string) => Promise<JobAnswer>,
): Promise<void> {
  const id = present(AGENT_JOB.exec(url.pathname)?.[1], 'the job id');
  const answered = await answer(props.supervisor.jobCaller(token), id);
  sendJson(res, answered.status, answered.body);
}

/** Every agent-API route whose path has a part of its own: GET a job, POST its cancel, collect or discard. */
const AGENT_PREFIX_ROUTES: Readonly<Record<string, AgentHandler>> = {
  [`GET ${Routes.agentJobs}/<id>`]: (props, _req, res, token, url) =>
    agentJob(props, res, token, url, (caller, id) => props.jobs.status(caller, id, url.searchParams.get('waitMs'))),
  [`POST ${Routes.agentJobs}/<id>/cancel`]: (props, _req, res, token, url) =>
    agentJob(props, res, token, url, (caller, id) => props.jobs.cancel(caller, id)),
  [`POST ${Routes.agentJobs}/<id>/collect`]: (props, _req, res, token, url) =>
    agentJob(props, res, token, url, (caller, id) => props.jobs.collect(caller, id)),
  [`POST ${Routes.agentJobs}/<id>/discard`]: (props, _req, res, token, url) =>
    agentJob(props, res, token, url, (caller, id) => props.jobs.discard(caller, id)),
  [`POST ${Routes.agentApi}/<id>`]: (props, req, res, token, url) =>
    answerApiCall(props, req, res, token, present(AGENT_API.exec(url.pathname)?.[1], 'the call id')),
  [`POST ${Routes.agentApi}/<id>/events`]: (props, req, res, token, url) =>
    answerApiEvents(props, req, res, token, present(AGENT_API_EVENTS.exec(url.pathname)?.[1], 'the stream id')),
};

/** Every route whose path has a part of its own, both families, by its pattern: what the tables of exact routes leave out. */
export const PREFIX_ROUTES: readonly string[] = [...Object.keys(V1_PREFIX_ROUTES), ...Object.keys(AGENT_PREFIX_ROUTES)];

/**
 * `POST /v1/portal/errors` (docs/plans/archive/portal.md R6): the page's failure report, exactly `{reason, detail}`. 204 and
 * logged, bounded; 400 for any other body; 413 for a body over PORTAL_ERROR_MAX_BYTES, read no further than one byte
 * past it. Neither refusal is logged as a client error.
 */
async function portalError(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength;
    if (size > PORTAL_ERROR_MAX_BYTES) {
      res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ error: `a report is at most ${PORTAL_ERROR_MAX_BYTES.toString()} bytes` }));
      return;
    }
    chunks.push(chunk as Buffer);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('body is not valid JSON');
  }
  const report = parsePortalError(body);
  if (typeof report === 'string') throw new BadRequest(report);
  props.portalErrors.record(report);
  res.writeHead(204);
  res.end();
}

/**
 * The request's `traceparent`, which a chat, embed or conversation post must
 * carry; with `traceId`, it must also be in that trace. Anything else is a 400.
 */
function traceparent(req: IncomingMessage, traceId?: string): TraceParent {
  const header = req.headers[TRACEPARENT_HEADER];
  const parent = parseTraceparent(typeof header === 'string' ? header : undefined);
  if (parent === undefined)
    throw new BadRequest(`${TRACEPARENT_HEADER} must be 00-<32 hex>-<16 hex>-01, naming the caller's span`);
  if (traceId !== undefined && parent.traceId !== traceId)
    throw new BadRequest(`${TRACEPARENT_HEADER} must be in the conversation's trace, ${traceId}`);
  return parent;
}

/** An OTLP/HTTP JSON body: application/json only (protobuf is not accepted). */
async function readTraces(req: IncomingMessage): Promise<unknown> {
  const type = req.headers['content-type'] ?? '';
  if (!/^application\/json(;|$)/.test(type))
    throw new BadRequest('spans must be sent as OTLP/HTTP JSON (content-type: application/json)');
  return readJson(req);
}

/** The error event every control stream can end with. */
export type StreamError = { readonly type: 'error'; readonly reason: ConversationErrorReason; readonly detail: string };

/** A control route's open SSE stream (docs/plans/archive/model-streaming.md R5, R6). */
export interface ControlStream<E extends { readonly type: string }> {
  /**
   * Writes one event; nothing once the stream has ended. A property of function type, not a method signature, so
   * passing it detached (`channel.watch(id, stream.write)`) is not an unbound-method risk: it closes over nothing
   * named `this`.
   */
  readonly write: (event: E) => void;
  /** Ends the stream (its heartbeat stops). */
  end(): void;
  /** Whether it has ended: the reader hung up, fell behind, or the route ended it. */
  ended(): boolean;
}

/**
 * Answers a control route with an SSE stream: `text/event-stream`, a `: heartbeat` comment every heartbeatMs, and
 * each event as `event:` and `data:` lines. A reader that falls more than SSE_MAX_UNWRITTEN_BYTES behind gets one
 * `error` `slow_reader` event after what is buffered, and its stream alone ends (R6): the writer, a model call
 * among them, never waits on it. `onEnd` runs once, when the stream ends for any reason. A stream opened with an
 * application key, `key`, also ends when the key does (docs/plans/chat.md, design 5.5 point 3; rulings R10, R13): the
 * work behind it goes on, its writes then going nowhere, as when its reader hangs up; and its listener on the key goes
 * when the stream ends, however it ends.
 *
 * A route ends its stream only once it has written how it ended, never in a `finally`: a throw past its own catch
 * must find the stream open, so createDaemonServer's catch cuts it (`res.destroy`) and no reader takes the stream for
 * a whole one. Ended first, the cut did nothing, and a reader saw a clean end with no ending event (the cleanup
 * review's R1-COV-005 tests found it in channelStop on 2026-10-23).
 */
export function controlStream<E extends { readonly type: string }>(
  props: DaemonServerProps,
  res: ServerResponse,
  route: { readonly route: string; readonly channel: string },
  onEnd: () => void,
  key?: AppKey,
  shaped?: Shaped<E | StreamError>,
): ControlStream<E | StreamError> {
  // A website session's send or start refused as its input or switch went, before this (R245): that is its answer, and
  // this stream ends before it begins.
  const refused = res.writableEnded;
  if (!refused) {
    res.writeHead(200, { 'content-type': SSE_CONTENT_TYPE, 'cache-control': 'no-store' });
    // At once, not with the first event: a caller waits a bounded time for an answer, and a message's file may take
    // longer to copy into the space than that (applications R81a).
    res.flushHeaders();
  }
  let ended = false;
  // A property, not a `let` (prefer-const): set once below, after the stream it ends is made.
  const unlisten: { fn: (() => void) | undefined } = { fn: undefined };
  const finish = (): void => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    unlisten.fn?.();
    onEnd();
    shaped?.closed();
  };
  // Under a session key each event is what its builder writes of it, maybe nothing (R122); else the event itself.
  const framed = (event: E | StreamError): string =>
    shaped === undefined ? sseEvent(event) : shaped.shape(event).map(sseEvent).join('');
  const send = (text: string): void => {
    if (ended || res.destroyed || res.writableEnded) return;
    res.write(text);
    if (res.writableLength <= SSE_MAX_UNWRITTEN_BYTES) return;
    const unwritten = res.writableLength;
    props.logger.error('stream.slow_reader', {
      ...route,
      unwrittenBytes: unwritten,
      error: new Error(
        `the reader of ${route.route} fell ${unwritten.toString()} bytes behind, over ${SSE_MAX_UNWRITTEN_BYTES.toString()}; its stream was ended`,
      ),
    });
    const slow: StreamError = {
      type: 'error',
      reason: 'slow_reader',
      detail: `the stream fell more than ${SSE_MAX_UNWRITTEN_BYTES.toString()} bytes behind its reader, and was ended`,
    };
    res.end(framed(slow));
    finish();
  };
  const heartbeat = setInterval(() => {
    send(SSE_HEARTBEAT);
  }, props.heartbeatMs);
  res.once('close', finish);
  const end = (): void => {
    if (!res.writableEnded) res.end();
    finish();
  };
  if (key !== undefined) unlisten.fn = props.appKeys.onEnd(key.id, end);
  // A response that closed before this was made (the route awaited first) will never emit its `close` again: its stream is
  // over at once, with what it holds let go, or its heartbeat and its listener on the key would be kept for good.
  if (refused || res.destroyed) finish();
  return {
    write: (event) => {
      // A website session's message is posted: a cut from now on may come after it reached the team (R245).
      if (event.type === 'posted') reachedTeam(res);
      const text = framed(event);
      if (text !== '') send(text);
    },
    end,
    ended: () => ended || res.destroyed,
  };
}

/**
 * How a stream under a session key writes (R122, R127): each event as SessionContent builds it, one instance for the
 * response, dropped with it, so the end of a model's text it holds back is never written once the stream is over; and
 * the count of what it was given and could not build logged once at the close (never written to the stream).
 */
export interface Shaped<E> {
  readonly shape: (event: E) => readonly { readonly type: string }[];
  readonly closed: () => void;
}

/** One SessionContent for one response, and the line that logs what it dropped when the response closes. */
function contentOf(
  props: DaemonServerProps,
  route: { readonly route: string; readonly channel: string },
): { readonly content: SessionContent; readonly closed: () => void } {
  const content = new SessionContent(cleaner(props.secrets), props.secrets);
  return {
    content,
    closed: () => {
      if (content.dropped > 0)
        props.logger.warn('session.content_dropped', {
          route: route.route,
          channel: route.channel,
          dropped: content.dropped,
        });
    },
  };
}

/** What a builder of SessionContent's gives, as the events to write: none for undefined. */
const asWritten = (event: object | undefined): readonly { readonly type: string }[] =>
  event === undefined ? [] : [event as { readonly type: string }];

/** The send stream of `POST /v1/conversations` under a session key: SessionContent's `said`. */
function saidShape(
  props: DaemonServerProps,
  route: { readonly route: string; readonly channel: string },
): Shaped<StartedConversationEvent | StreamError> {
  const { content, closed } = contentOf(props, route);
  return { shape: (event) => asWritten(content.said(event)), closed };
}

/** The launch stream of `POST /v1/apps/run` under a session key: SessionContent's `launch`. */
function launchShape(
  props: DaemonServerProps,
  route: { readonly route: string; readonly channel: string },
): Shaped<AppRunEvent | StreamError> {
  const { content, closed } = contentOf(props, route);
  return { shape: (event) => asWritten(content.launch(event)), closed };
}

/** The channel's stream of `GET /v1/channel` under a session key: SessionContent's `watched`. */
function watchShape(
  props: DaemonServerProps,
  route: { readonly route: string; readonly channel: string },
): Shaped<WatchEvent | StreamError> {
  const { content, closed } = contentOf(props, route);
  return { shape: (event) => content.watched(event) as { readonly type: string }[], closed };
}

/**
 * The stop's stream of `POST /v1/channel/stop` under a session key: each event field by field, its failure a fixed
 * sentence (apps/session-rules.ts); a stream's own end for a slow reader as SessionContent writes an error.
 */
function stopShape(
  props: DaemonServerProps,
  route: { readonly route: string; readonly channel: string },
): Shaped<ChannelStopEvent | StreamError> {
  const { content, closed } = contentOf(props, route);
  return {
    shape: (event) =>
      event.type === 'error' && event.reason !== 'channel_stop_failed'
        ? asWritten(content.said(event))
        : asWritten(sessionStop(event)),
    closed,
  };
}

/**
 * Whether `key` is a session key whose answer was cut because it ended (sessionAdmitted): a write admitted before the
 * end, looked at again after its last await, then does nothing (R131; security review 1, issue 4). A local key's request
 * goes on as it always has.
 */
function endedUnder(key: AppKey | undefined, res: ServerResponse): boolean {
  // Ended before an answer began: by the key's end (destroyed), or by the website's input or switch (refused, R245).
  return key !== undefined && isSessionKey(key) && (res.destroyed || res.writableEnded);
}

/**
 * The key a stop's stream ends with: a session key's (R131: every stream under one ends with it), none for any other,
 * whose stop's stream has never ended with its key.
 */
function sessionOnly(key: AppKey | undefined): SessionKey | undefined {
  return key !== undefined && isSessionKey(key) ? key : undefined;
}

/** The shape of a stream for `key`: `shape`'s under a session key, none (the events as they are) under any other. */
function shapedFor<E>(key: AppKey | undefined, shape: () => Shaped<E>): Shaped<E> | undefined {
  return key !== undefined && isSessionKey(key) ? shape() : undefined;
}

/**
 * `POST /v1/channel/stop`'s stream (docs/plans/archive/portal-demo-stop.md R1–R3): `stopping` with the agents on the channel,
 * one `agent_stopped` as each is gone, then each model server stopped because no agent needs it, then `stopped`; a
 * failure of either step is one `error` event, already logged where it happened. A stop begun goes on if the reader
 * hangs up: its agents are drained, and its outcome logged, whether or not anyone reads it.
 */
async function channelStop(
  props: DaemonServerProps,
  res: ServerResponse,
  name: string,
  source: 'portal' | 'cli',
  key?: AppKey,
): Promise<void> {
  const streamRoute = { route: Routes.channelStop, channel: name };
  const stream = controlStream<ChannelStopEvent>(
    props,
    res,
    streamRoute,
    () => undefined,
    sessionOnly(key),
    shapedFor(key, () => stopShape(props, streamRoute)),
  );
  try {
    stream.write({ type: 'stopping', channel: name, handles: props.supervisor.agentsOn(name) });
    const handles = await props.supervisor.stopChannel(name, source, (handle) => {
      stream.write({ type: 'agent_stopped', handle });
    });
    let modelServers: string[];
    try {
      modelServers = await props.stopIdleModels();
    } catch (error) {
      props.logger.error('model_server.stop_idle_failed', { channel: name, error });
      stream.write({
        type: 'error',
        reason: 'channel_stop_failed',
        detail: `its agents stopped, but the idle model servers' stop failed: ${error instanceof Error ? error.message : String(error)}`,
      });
      stream.end();
      return;
    }
    for (const model of modelServers) stream.write({ type: 'model_server_stopped', model });
    stream.write({ type: 'stopped', channel: name, handles, modelServers });
  } catch (error) {
    // Anything but the stop's own failure is a defect: thrown on with the stream open, for createDaemonServer to cut.
    if (!(error instanceof ChannelStopFailed)) throw error;
    stream.write({ type: 'error', reason: 'channel_stop_failed', detail: error.message });
  }
  // Not in a finally (controlStream says why).
  stream.end();
}

/** `POST /v1/conversations`'s body, checked (conversation()'s `request`; also postConversationMessage's). */
type ConversationRequest = {
  user: { readonly id: string; release(): void };
  recipe: string | undefined;
  to: string | undefined;
  text: string;
  /** The upload it goes with (applications R81a): copied into the channel's space once its agents are there. */
  attached: HeldUpload | undefined;
  /** Its conversation's budget (patterns-phase-3 R15), checked. */
  budget: ConversationBudgetRequest | undefined;
  /** The topic it is for (R21), never with `to`. */
  topic: string | undefined;
  /** The conversation it answers (R25): alone, with no recipe, to, attachments, budget or topic. */
  answers: string | undefined;
  /** The rungs its recipe's launch takes (model-ladder R9); `{}` for none. */
  rungs: LaunchRungs;
  /** The application key it was sent with, whose end ends its stream (ruling R13); undefined for any other caller. */
  key: AppKey | undefined;
  /** The label its page gave the conversation (chat step 9, R17); undefined for none. */
  thread: string | undefined;
  /** The person's zone, checked (chat-vera R3): given to the agent with the input, held in memory, never stored or logged. */
  timeZone: string | undefined;
  /** Why the page's zone was dropped, when it was: logged where the message is posted (chat-vera R3). */
  droppedZone: ZoneDropped | undefined;
  /** The key its page sent it under, which makes a repeat of it harmless (R17, R42); undefined for none. */
  sendKey: string | undefined;
  /** The memory's hold on that key, when this send is the one that posts under it: settled when it posts or ends. */
  hold: SendHold | undefined;
  /** `true` (chat step 10, R45): the team of the application is started if it is not up, and the prompt held until it is. */
  start: true | undefined;
  /** The upload a prompt that starts the team names, read from the body before anything is held (R56); none for any other send. */
  attachmentId: string | undefined;
};

/**
 * A body's `rungs` (docs/plans/archive/model-ladder.md R9), checked: `{}` when absent; 400 when malformed, or when the body
 * launches nothing (`launches` false) for it to choose for.
 */
function launchRungs(body: { readonly [key: string]: unknown }, launches: boolean): LaunchRungs {
  const raw = body['rungs'];
  if (raw === undefined) return {};
  const problem = rungsProblem(raw);
  if (problem !== undefined) throw new BadRequest(problem);
  if (!launches) throw new BadRequest('rungs is given only with the recipe or team it launches');
  return raw as LaunchRungs;
}

/**
 * Optionally brings a recipe's agent online on the channel, posts the user's
 * message there, and streams the conversation until the CLI hangs up.
 */
async function conversation(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  request: ConversationRequest,
): Promise<void> {
  // A property, not a `let`: assigned exactly once (below), with every other reference inside the closures that read
  // it before that point (prefer-const); `fn` stays undefined, and `unwatch.fn?.()` a safe no-op, until then.
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  let posted = false;
  // Set once its file is in the channel's space, which the closures below read.
  const file: { placed: PlacedFiles | undefined } = { placed: undefined };
  // However the conversation is refused — its recipe, the hang-up before the post, the post itself — what was copied
  // into the space for it is rolled back (R3a), and the upload it named goes, but on an application's channel, whose
  // page sends the same one again (applications R82). Said once, at the first refusal.
  const refuseUpload = (): void => {
    if (request.attached === undefined || posted) return;
    posted = true;
    if (file.placed !== undefined) props.files.refused(channel.name, file.placed.upload);
    if (!isAppChannel(channel.name)) void props.uploads.refused(request.attached);
  };
  const streamRoute = { route: Routes.conversations, channel: channel.name };
  const stream = controlStream<StartedConversationEvent>(
    props,
    res,
    streamRoute,
    () => {
      unwatch.fn?.();
      request.user.release();
    },
    request.key,
    shapedFor(request.key, () => saidShape(props, streamRoute)),
  );
  const write = stream.write;
  // A website session's send cut before its post is not sent, and says so (R245); the checks below then post nothing.
  notSentBy(res, () => {
    write({ type: 'not_sent', reason: 'switch_off', detail: INPUT_OFF_DETAIL });
    stream.end();
  });
  const fail = (event: string, error: unknown): void => {
    refuseUpload();
    const reason = classify(error);
    props.logger.error(event, {
      channel: channel.name,
      recipe: request.recipe ?? null,
      to: request.to ?? null,
      reason,
      error,
    });
    write({ type: 'error', reason, detail: streamDetail(error) });
    stream.end();
  };

  if (request.recipe !== undefined) {
    try {
      await props.supervisor.ensureOnline(
        request.recipe,
        channel,
        {
          phase: (phase, detail) => {
            write({ type: 'phase', phase, detail });
          },
          announced: (message, resumed, exposesFiles) => {
            write({
              type: 'announced',
              message,
              ...(resumed === undefined ? {} : { resumed }),
              ...(exposesFiles === undefined ? {} : { exposesFiles }),
            });
          },
          // A message command does not follow a persisted agent's re-sends: their replies go to the channel (agent-persistence R9 (h)).
          resent: () => undefined,
        },
        request.rungs,
      );
    } catch (error) {
      // Refused, not failed (licence-agreement R3): logged at info by the check, never as an agent unavailable.
      if (error instanceof LicencesNotAgreed) {
        refuseUpload();
        write(licencesRefusal(error));
        stream.end();
        return;
      }
      fail('conversation.agent_unavailable', error);
      return;
    }
  }
  // The CLI hung up (or fell behind) while the agent came online: nothing is posted for nobody to read.
  if (stream.ended()) {
    refuseUpload();
    return;
  }

  const given = await attachedFile(props, channel, request, stream, file);
  // That wait (a file's copy into the space, or the tick of an await with no file) may have ended the stream: the
  // application key ended, or the page hung up. Its user is released then, so a post would throw; nothing is posted for
  // nobody to read, and, as at the hang-up above, the upload is refused and no error is logged.
  if (!given || stream.ended()) {
    refuseUpload();
    return;
  }

  // Post and subscribe in the same tick. A delivery to an agent that does not persist is made in post(); one to a
  // persisted agent waits for its entry's write (agent-persistence R9 (a)) and comes later. Every later event —
  // a deferred delivery's, a post, an ack, a leave — arrives after this tick, so nothing is missed between the two.
  const message = postConversationMessage(
    props,
    channel,
    { ...request, attachments: file.placed?.files },
    stream,
    write,
    fail,
    refuseUpload,
  );
  if (message === undefined) return;
  // At once, in the tick of the post: a repeat waiting on this key is answered with it, and nothing between can end this send.
  request.hold?.posted(message);
  if (request.attached !== undefined && file.placed !== undefined) {
    posted = true;
    // Kept, and each file logged files.attached with the agents it reaches (R8, R14).
    props.files.used(channel.name, file.placed.upload, { user: request.user.id, agents: channel.handles() });
    // An application's goes with the next message too (applications R82).
    void props.uploads.went(request.attached, !isAppChannel(channel.name)).catch((error: unknown) => {
      props.logger.error('files.held_record_failed', { channel: channel.name, error });
    });
  }
  unwatch.fn = channel.watch(message.conversation, write);
  write({ type: 'posted', message, working: channel.working(message.conversation) });
  // A message no agent received (nobody on the channel) is idle from the start: the harness answers it now.
  channel.concludeIfUnanswered(message.conversation);
  props.logger.info('conversation.started', {
    channel: channel.name,
    conversation: message.conversation,
    recipe: request.recipe ?? null,
    ...(request.answers === undefined ? {} : { answers: true }),
  });
  // The response's close is the client hanging up (or the stream ended on error). The request's own 'close' had already
  // fired once its body was read, so a listener on it never ran: no conversation.closed was ever logged before
  // 2026-09-30 (found by agent-files A9, whose eval waits on it). The response cannot have closed yet: a close before
  // the stream.ended() check above (the one after the file's wait) returned there, and nothing since has awaited, while
  // Node emits a response's 'close' only from a later tick.
  res.once('close', () => {
    props.logger.info('conversation.closed', { channel: channel.name, conversation: message.conversation });
  });
}

/**
 * A prompt sent with `start: true` as the daemon holds it (chat step 10, R45 to R50, R56): what {@link HeldPrompts} holds,
 * with the upload that goes with it and what the request that sent it does at the post, which no page being there changes.
 * Made before the request's first await, and filled in as the request goes on.
 */
export interface HeldRequest extends HeldPrompt {
  /** The person's zone, checked (chat-vera R3): in memory with the prompt, given to the agent when it is posted, never stored. */
  timeZone?: string;
  /** Why the page's zone was dropped, when it was: logged when the prompt is posted. */
  droppedZone?: ZoneDropped;
  /** The upload it goes with: kept as the prompt's own until it is posted or not sent, so its expiry cannot take it (R47). */
  upload: HeldUpload | undefined;
  /** Its file as copied into the channel's space, once the team is up and until the prompt is posted or not sent. */
  placed: PlacedFiles | undefined;
  /** The memory's hold on its key, settled when it posts and, in the turn it is not sent, let go (R56). */
  hold: SendHold | undefined;
  /** The stream of the request that sent it, once it has one; none while the request is still checking, and none to write to after. */
  wire:
    | {
        readonly res: ServerResponse;
        readonly stream: ControlStream<StartedConversationEvent | StreamError>;
        readonly unwatch: { fn: (() => void) | undefined };
      }
    | undefined;
  /**
   * Done in the tick the prompt is posted in (R50): the key's hold, the file's record, the stream's `posted` and its
   * subscription to the conversation, if the page is still there, and the logs. Never throws: the message is posted.
   */
  readonly posted: (message: ConversationMessage) => void;
}

/** The prompt of a request that sent `start: true`, before anything of it is checked (R56): its user, its text, its key. */
function heldRequestOf(
  props: HeldPostProps,
  channel: Channel,
  user: string,
  request: Pick<ConversationRequest, 'text' | 'thread' | 'sendKey' | 'attachmentId' | 'timeZone' | 'droppedZone'>,
  web: boolean,
): HeldRequest {
  const prompt: HeldRequest = {
    user,
    key: present(request.sendKey, 'the key a start names'),
    text: request.text,
    // T9: a website session's prompt, which the website's input turned off takes back (HeldPrompts.inputOff).
    ...(web ? { web: true as const } : {}),
    ...(request.thread === undefined ? {} : { thread: request.thread }),
    ...(request.timeZone === undefined ? {} : { timeZone: request.timeZone }),
    ...(request.droppedZone === undefined ? {} : { droppedZone: request.droppedZone }),
    ...(request.attachmentId === undefined ? {} : { attachments: request.attachmentId }),
    upload: undefined,
    placed: undefined,
    hold: undefined,
    wire: undefined,
    posted: (message) => {
      prompt.hold?.posted(message);
      postedHeld(props, channel, prompt, message);
    },
    onNotSent: () => {
      prompt.hold?.failed();
    },
  };
  return prompt;
}

/** The pieces of the daemon the records a held prompt's post makes read. */
type HeldPostProps = Pick<DaemonServerProps, 'files' | 'uploads' | 'logger'>;

/** The pieces of the daemon the posting of a held prompt reads. */
type HeldWork = Pick<DaemonServerProps, 'channels' | 'files' | 'uploads' | 'logger'>;

/**
 * `POST /v1/conversations` with `start: true` (chat step 10, R45 to R50, R56): the prompt is already `HeldPrompts`' (it was
 * accepted in the turn its key was held), and what is left here is its request's own: the application is checked as `POST
 * /v1/apps/run` checks it (its refusal is a status and a body, no stream, and the prompt is refused with those words, which
 * a repeat that follows it is given too), the upload looked up, and the stream opened. The team is started if it is not up
 * and the prompt posted once every member is online, whether or not this page stays. The stream is the team's start, each
 * of its events as `start`, and then `posted` and the conversation's own events, or one `not_sent` with its reason and the
 * stream's end. A hang-up, or the key's end, ends the stream and nothing else.
 */
async function conversationStarted(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  caller: Caller,
  body: { readonly [key: string]: unknown },
  user: string,
  prompt: HeldRequest,
  accepted: Accepted,
): Promise<void> {
  const slug = present(appOfChannel(channel.name), 'the application a start names');
  try {
    const app = await props.appRuns.check(slug);
    if ('status' in app) {
      accepted.refuse(refusalWords(app.body));
      const key = appKeyOf(caller);
      sendJson(
        res,
        app.status,
        key !== undefined && isSessionKey(key) ? sessionRefusal(app.status, app.body) : app.body,
      );
      return;
    }
    const attached = await conversationUpload(props, channel, body, user);
    // A session that ended in those awaits sent nothing (R131): its prompt is let go, and nothing is started for it.
    if (endedUnder(appKeyOf(caller), res)) {
      accepted.refuse('the key that sent the prompt ended before it was started');
      return;
    }
    // A page that hung up in those awaits loses only its stream: the prompt's key is held, so the prompt goes on (R56).
    await conversationHeld(props, res, channel, caller, user, prompt, accepted, attached);
  } catch (error) {
    // Refused, after the prompt was accepted: its key is let go and a repeat that follows it is told so; the refusal itself
    // is the route's own. Nothing to do once the prompt has left.
    accepted.refuse(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** The words of a refusal's body, which a repeat that follows the prompt is given as its `detail`. */
function refusalWords(body: unknown): string {
  const { error } = body as { readonly error?: unknown };
  return typeof error === 'string' ? error : 'the request was refused';
}

/** The page's stream for a prompt that passed its checks: opened, the start begun, and left open until the prompt has left. */
async function conversationHeld(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  caller: Caller,
  user: string,
  prompt: HeldRequest,
  accepted: Accepted,
  attached: HeldUpload | undefined,
): Promise<void> {
  const claim = channel.claimUser(user);
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const streamRoute = { route: Routes.conversations, channel: channel.name };
  const key = appKeyOf(caller);
  const stream = controlStream<StartedConversationEvent>(
    props,
    res,
    streamRoute,
    () => {
      unwatch.fn?.();
      claim.release();
    },
    key,
    shapedFor(key, () => saidShape(props, streamRoute)),
  );
  prompt.wire = { res, stream, unwatch };
  // Cut before its prompt is posted, the page is told so in the cut's own turn, before any key's end can close the stream
  // with nothing said; the held prompts take the prompt back (R245; the second review's I2).
  notSentBy(res, () => {
    stream.write({ type: 'not_sent', reason: 'switch_off', detail: INPUT_OFF_DETAIL });
    stream.end();
  });
  const letGo = attached === undefined ? undefined : props.uploads.keep(attached);
  prompt.upload = attached;
  try {
    accepted.start(
      offering<AppRunEvent>(props, caller, (event) => {
        stream.write({ type: 'start', event });
      }),
    );
    const outcome = await accepted.outcome;
    if (outcome.sent) return;
    stream.write({ type: 'not_sent', reason: outcome.reason, detail: outcome.detail });
    // Not in a finally (controlStream says why).
    stream.end();
  } finally {
    // Its keep only: the upload lives or expires by its channel's ordinary rule, since another prompt or the person may
    // still need it (R47, amended).
    letGo?.();
  }
}

/**
 * A repeat of the key of a prompt that is held (chat step 10, R56): its stream opens at once, with heartbeats, and is given
 * the events of the start so far and the later ones; it ends as the prompt does, with `posted` and the conversation's
 * events, or one `not_sent` with the reason and detail the prompt was told. It sends nothing and holds nothing of the
 * prompt's but a listener, which goes when it ends or its page hangs up.
 */
async function conversationFollowed(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  caller: Caller,
  user: string,
  request: Pick<ConversationRequest, 'text' | 'thread' | 'sendKey' | 'to'>,
  following: Following,
): Promise<void> {
  const claim = channel.claimUser(user);
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const streamRoute = { route: Routes.conversations, channel: channel.name };
  const key = appKeyOf(caller);
  const stream = controlStream<StartedConversationEvent>(
    props,
    res,
    streamRoute,
    () => {
      unwatch.fn?.();
      claim.release();
    },
    key,
    shapedFor(key, () => saidShape(props, streamRoute)),
  );
  // A repeat that follows a held prompt is told not sent as the prompt's own stream is, if cut before it is posted (R245).
  notSentBy(res, () => {
    stream.write({ type: 'not_sent', reason: 'switch_off', detail: INPUT_OFF_DETAIL });
    stream.end();
  });
  const stop = following.listen(
    offering<AppRunEvent>(props, caller, (event) => {
      stream.write({ type: 'start', event });
    }),
  );
  try {
    const outcome = await settledOrClosed(res, following.outcome);
    if (outcome === undefined || stream.ended()) return;
    if (!outcome.sent) {
      stream.write({ type: 'not_sent', reason: outcome.reason, detail: outcome.detail });
      stream.end();
      return;
    }
    const begun = props.sends.begin(
      channel.name,
      user,
      present(request.sendKey, 'the key a repeat names'),
      request.text,
      {
        ...(request.thread === undefined ? {} : { thread: request.thread }),
        ...(request.to === undefined ? {} : { to: request.to }),
      },
    );
    if (begun.kind !== 'posted') {
      // The prompt was posted, so its key is remembered: anything else is the daemon's own defect, said and logged.
      if (begun.kind === 'new') begun.hold.failed();
      throw new Error('the key of a prompt that was posted is not remembered');
    }
    repeatedOn(props, res, channel, stream, unwatch, { ...begun.message, text: request.text });
  } finally {
    stop();
  }
}

/**
 * What a held prompt's request does in the tick its prompt is posted in: the file's record, the conversation's
 * subscription and its `posted` event when the page is still there, and the logs. The conversation goes on if it is not.
 */
function postedHeld(props: HeldPostProps, channel: Channel, prompt: HeldRequest, message: ConversationMessage): void {
  if (prompt.upload !== undefined && prompt.placed !== undefined) {
    // Kept, and each file logged files.attached with the agents it reaches (R8, R14); an application's goes with the next
    // message too (applications R82).
    props.files.used(channel.name, prompt.placed.upload, { user: prompt.user, agents: channel.handles() });
    void props.uploads.went(prompt.upload, false).catch((error: unknown) => {
      props.logger.error('files.held_record_failed', { channel: channel.name, error });
    });
  }
  const { wire } = prompt;
  const watched = wire !== undefined && !wire.stream.ended();
  if (watched) {
    wire.unwatch.fn = channel.watch(message.conversation, wire.stream.write);
    wire.stream.write({ type: 'posted', message, working: channel.working(message.conversation) });
  }
  channel.concludeIfUnanswered(message.conversation);
  props.logger.info('conversation.started', {
    channel: channel.name,
    conversation: message.conversation,
    recipe: null,
  });
  const closed = (): void => {
    props.logger.info('conversation.closed', { channel: channel.name, conversation: message.conversation });
  };
  // A page that hung up while its prompt was held has no close left to wait for: its conversation is closed to it already.
  if (watched) wire.res.once('close', closed);
  else closed();
}

/**
 * Gives a held prompt's file to the team, now that it is up (chat step 10, R47): copied into the channel's space as a
 * message's is. Resolves with what takes the copy back, for a prompt that is then not posted; rejects with the words the
 * person is shown, the copy's own failure logged as a message's is.
 */
export async function bringHeldPrompt(props: HeldWork, slug: string, prompt: HeldRequest): Promise<() => void> {
  const upload = present(prompt.upload, 'the upload a prompt with an attachment holds');
  const channel = props.channels.get(appChannel(slug));
  const copied = await copyAttached(props, channel, upload);
  if ('why' in copied) {
    props.logger.warn('conversation.attachment_failed', { channel: channel.name, why: copied.why });
    throw new Error(copied.why);
  }
  prompt.placed = copied;
  return () => {
    prompt.placed = undefined;
    props.files.refused(channel.name, copied.upload);
  };
}

/**
 * Posts a held prompt to the entry of its application's team, now that `run` says every member is online (chat step 10,
 * R50): a conversation of its person's, the key and thread it was sent with, its file if it has one, and then what its
 * request does at the post. The person is claimed online for the post alone, as the page that sent it may be gone.
 * Returns the conversation's id; throws when the prompt cannot be posted, and then nothing was.
 */
export function postHeldPrompt(
  props: Pick<DaemonServerProps, 'channels' | 'logger'>,
  slug: string,
  prompt: HeldRequest,
  run: AppRunState,
): string {
  const channel = props.channels.get(appChannel(slug));
  const handle = entryOnline(channel, run);
  const user = channel.claimUser(prompt.user);
  try {
    const message = channel.postToConversation({
      from: user.id,
      kind: 'input',
      text: prompt.text,
      to: handle,
      ...(prompt.placed === undefined ? {} : { attachments: prompt.placed.files }),
      ...(prompt.thread === undefined ? {} : { thread: prompt.thread }),
      ...(prompt.timeZone === undefined ? {} : { timeZone: prompt.timeZone }),
      key: prompt.key,
    });
    zoneDropped(props, channel.name, prompt.droppedZone);
    // The message is posted, and no failure of what its request then does makes it not: logged, never thrown.
    try {
      prompt.posted(message);
    } catch (error) {
      props.logger.error('conversation.held_post_failed', {
        channel: channel.name,
        conversation: message.conversation,
        error,
      });
    }
    return message.conversation;
  } finally {
    user.release();
  }
}

/**
 * The handle of the team's entry as it is online now, which is not the one the run named when it said every member was up:
 * the entry may have left since, or have been restarted under another handle. The first of its handles by number, as the API
 * member's is (R38). None online is a `partly_up`: the prompt was not sent and the team is to be stopped and started again.
 */
function entryOnline(channel: Channel, run: AppRunState): string {
  const entry = present(
    run.roster.find((each) => each.entry),
    'the entry of the team a prompt is posted to',
  );
  const online = channel
    .handles()
    .filter((handle) => memberOf(handle) === entry.member)
    .sort((a, b) => handleNumber(a) - handleNumber(b))[0];
  if (online === undefined)
    throw new NotPostable(
      'partly_up',
      `the team's entry, ${entry.member}, left before the prompt could be sent: stop the team, then start it`,
    );
  return online;
}

/** A message's files where its channel's agents read them, with the id the space keeps them by until it is posted. */
interface PlacedFiles {
  readonly upload: string;
  readonly files: readonly Attachment[];
}

/**
 * conversation()'s file, when its message has one, copied into the channel's space and set on `file`: true to go on and
 * post (the caller still checks that the stream is open, which this wait may have ended); false when the conversation is
 * over, the space having refused the file (said on the stream, which is ended).
 */
async function attachedFile(
  props: DaemonServerProps,
  channel: Channel,
  request: ConversationRequest,
  stream: ControlStream<ConversationEvent | StreamError>,
  file: { placed: PlacedFiles | undefined },
): Promise<boolean> {
  const { attached } = request;
  if (attached === undefined) return true;
  const copied = await copyAttached(props, channel, attached);
  if ('why' in copied) {
    props.logger.warn('conversation.attachment_failed', { channel: channel.name, why: copied.why });
    stream.write({ type: 'error', reason: 'attachment_failed', detail: copied.why });
    stream.end();
    return false;
  }
  file.placed = copied;
  return true;
}

/** A message's upload copied into the channel's space, or why not: a failure of the copy itself is logged and given as its words. */
async function copyAttached(
  props: HeldPostProps,
  channel: Channel,
  attached: HeldUpload,
): Promise<PlacedFiles | { readonly why: string }> {
  return placeFiles(props, channel, attached).catch((error: unknown) => {
    props.logger.error('conversation.attachment_failed', { channel: channel.name, error });
    return { why: notGiven(attached, 'copy_failed', '') };
  });
}

/** The space's refusals whose own words say what to do; any other's may hold an error of this computer's, its paths in it. */
const SAID_AS_IS: ReadonlySet<UploadRefusal> = new Set([
  'space_bytes',
  'space_entries',
  'returned_full',
  'space_busy',
  'stopping',
  'holds_asha_secret',
]);

/** Why a message's file was not given to its channel's agents, naming the file, with nothing of this computer's. */
function notGiven(upload: HeldUpload, reason: UploadRefusal, detail: string): string {
  const names = upload.files.map((file) => file.name).join(', ');
  const why = SAID_AS_IS.has(reason)
    ? detail
    : `${reason}; the server's log says why. Send it again, or attach it again`;
  return `${names} could not be given to the team: ${why}`;
}

/**
 * A kept upload copied into its channel's space (applications R81a), by the space's own upload (agent-files R3a): checked
 * again as it passes, under the space's lock and bounds. Or why not, in words to act on: nobody is on the channel, whose
 * space may outlive its agents, or the space refused it.
 */
async function placeFiles(
  props: Pick<DaemonServerProps, 'files' | 'uploads'>,
  channel: Channel,
  upload: HeldUpload,
): Promise<PlacedFiles | { readonly why: string }> {
  const { name } = channel;
  if (!props.files.exists(name) || channel.handles().length === 0)
    return { why: `nobody is on channel ${name} to read the file: start an agent or a team there, then send it again` };
  const body = props.uploads.body(upload);
  // Given back whole or not: a copy refused before it read the end leaves the rest, and the kept file would stay in use.
  const copied = await props.files
    .upload({ channel: name, user: upload.user, body: { [Symbol.asyncIterator]: () => body } })
    .finally(() => body.return());
  // The space's own words go to its log (files.refused); a person is told what they can act on.
  if (!copied.ok) return { why: notGiven(upload, copied.reason, copied.detail) };
  const claimed = props.files.claim(name, copied.answer.upload);
  if (!claimed.ok) throw new Error(claimed.detail);
  return { upload: copied.answer.upload, files: claimed.attachments };
}

/**
 * conversation()'s post, in the same tick it subscribes (R9 (a), as conversation() describes): the answer to an
 * ask, or a message to the channel. Refused (not failed) outcomes — NotAwaiting (R25), UnknownTopic (R22),
 * PendingFull — write their own `error` event and end the stream themselves; undefined either way, so conversation()
 * can tell them apart from the posted message only by that return. Extracted from conversation() to keep its
 * cognitive complexity within bound; the checks and their order are unchanged.
 */
function postConversationMessage(
  props: DaemonServerProps,
  channel: Channel,
  request: ConversationRequest & { readonly attachments: readonly Attachment[] | undefined },
  stream: ControlStream<ConversationEvent | StreamError>,
  write: (event: ConversationEvent | StreamError) => void,
  fail: (event: string, error: unknown) => void,
  refuseUpload: () => void,
): ConversationMessage | undefined {
  try {
    const posted =
      request.answers !== undefined
        ? channel.answer({ from: request.user.id, conversation: request.answers, text: request.text })
        : channel.postToConversation({
            from: request.user.id,
            kind: 'input',
            text: request.text,
            ...(request.to === undefined ? {} : { to: request.to }),
            ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
            ...(request.budget === undefined ? {} : { budget: request.budget }),
            ...(request.topic === undefined ? {} : { topic: request.topic }),
            ...sendLabelsOf(request),
          });
    if (request.answers === undefined) zoneDropped(props, channel.name, request.droppedZone);
    return posted;
  } catch (error) {
    if (handleConversationRefusal(props, channel, request, stream, write, refuseUpload, error)) return undefined;
    fail('conversation.post_failed', error);
    return undefined;
  }
}

/** A post's `thread`, `key` and `timeZone` (chat step 9, R17; chat-vera R3), each only when the page gave it: a post with none is exactly as before. */
function sendLabelsOf(request: ConversationRequest): {
  readonly thread?: string;
  readonly key?: string;
  readonly timeZone?: string;
} {
  return {
    ...(request.timeZone === undefined ? {} : { timeZone: request.timeZone }),
    ...(request.thread === undefined ? {} : { thread: request.thread }),
    ...(request.sendKey === undefined ? {} : { key: request.sendKey }),
  };
}

/**
 * The three refused-not-failed outcomes of postConversationMessage's post, each writing its own `error` event and
 * ending the stream: true if `error` was one of them (handled), false (fail() is the caller's to call) otherwise.
 * Extracted from postConversationMessage to keep its cognitive complexity within bound; the checks, their order and
 * what each does are unchanged.
 */
function handleConversationRefusal(
  props: DaemonServerProps,
  channel: Channel,
  request: ConversationRequest,
  stream: ControlStream<ConversationEvent | StreamError>,
  write: (event: ConversationEvent | StreamError) => void,
  refuseUpload: () => void,
  error: unknown,
): boolean {
  if (error instanceof NotAwaiting) {
    // Refused, not failed (R25): the conversation does not wait for this answer; nothing was posted.
    // Never its detail, which can name users (agent-persistence R15: no user in a warn record).
    props.logger.warn('conversation.refused', {
      channel: channel.name,
      reason: 'not_awaiting',
      // NotAwaiting comes only from channel.answer(), which postConversationMessage calls only for an answer.
      conversation: present(request.answers, 'the conversation an answer names'),
    });
    write({ type: 'error', reason: 'not_awaiting', detail: error.message });
    stream.end();
    return true;
  }
  if (error instanceof UnknownTopic) {
    refuseUpload();
    // Refused, not failed (R22): the user named a topic nobody on the channel takes; nothing was posted.
    props.logger.warn('conversation.refused', { channel: channel.name, reason: 'unknown_topic', topic: error.topic });
    write({ type: 'error', reason: 'unknown_topic', detail: error.message });
    stream.end();
    return true;
  }
  if (error instanceof PendingFull) {
    refuseUpload();
    // Refused, not failed: the journal logged state.pending_full at warn; the stream has answered 200, so its error event says it.
    write({ type: 'error', reason: 'pending_full', detail: error.message });
    stream.end();
    return true;
  }
  return false;
}

/** A launch's refusal for licences not agreed (licence-agreement R3), as the launch, conversation and space streams carry it. */
function licencesRefusal(error: LicencesNotAgreed): LicencesNotAgreedEvent {
  return { type: 'error', reason: 'licences_not_agreed', detail: error.message, agreement: error.agreement };
}

/**
 * What the `✗` line of the launching command shows: the error's message and, for an agent that exited before
 * coming online, its log's last lines — which no log event carries (agent-persistence R15).
 */
function streamDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = agentStartFailure(error);
  return cause === undefined || cause.tail === '' ? error.message : `${error.message}:\n${cause.tail}`;
}

/** The AgentStartFailed behind `error`: itself, or (a team's launch) its cause; undefined for neither. */
function agentStartFailure(error: Error): AgentStartFailed | undefined {
  if (error instanceof AgentStartFailed) return error;
  if (error instanceof TeamLaunchFailed && error.cause instanceof AgentStartFailed) return error.cause;
  return undefined;
}

/**
 * The conversations a launch re-sends users' messages in, followed on its stream (agent-persistence R9 (i)): each
 * watched from the tick it starts, its events held until the route has written `launched` (or `team_launched`) —
 * counted toward the stream's unwritten bound — then written after `resending`, in order, and live after that, and
 * `settled` for each; `done` resolves once every one has settled, or the stream has ended. A hang-up drops every
 * watch and callback.
 */
export class ResentFollower {
  private readonly followed: {
    readonly conversation: string;
    readonly savedAt: string;
    held: LaunchEvent[] | undefined;
    settled: boolean;
  }[] = [];
  private readonly drops: (() => void)[] = [];
  private live = false;
  private heldBytes = 0;
  private finish!: () => void;
  readonly done = new Promise<void>((resolve) => (this.finish = resolve));

  constructor(
    private readonly channel: Channel,
    private readonly stream: ControlStream<LaunchEvent | StreamError>,
    private readonly logger: Logger,
  ) {}

  /** The supervisor's report that a re-send started or joined `conversation` (OnlineSink.resent): watched in this tick. */
  add(conversation: string, savedAt: string): void {
    if (this.stream.ended()) return;
    const entry = { conversation, savedAt, held: this.live ? undefined : ([] as LaunchEvent[]), settled: false };
    this.followed.push(entry);
    if (this.live) this.stream.write({ type: 'resending', conversation, savedAt });
    this.drops.push(
      this.channel.watch(conversation, (event) => {
        this.forward(entry, event);
      }),
    );
    this.drops.push(
      this.channel.whenSettled(conversation, () => {
        entry.settled = true;
        if (entry.held === undefined) this.stream.write({ type: 'settled', conversation });
        this.check();
      }),
    );
  }

  /** `launched` (or `team_launched`) is written: every held conversation's `resending`, its held events, and `settled` if it came. */
  go(): void {
    this.live = true;
    for (const entry of this.followed) {
      // go() runs once, before which add() holds every entry's events: each has its list here.
      const held = present(entry.held, "a followed conversation's held events, before go()");
      entry.held = undefined;
      this.stream.write({ type: 'resending', conversation: entry.conversation, savedAt: entry.savedAt });
      for (const event of held) this.stream.write(event);
      if (entry.settled) this.stream.write({ type: 'settled', conversation: entry.conversation });
    }
    this.check();
  }

  /** Stops following: every watch and whenSettled callback dropped. */
  close(): void {
    for (const drop of this.drops.splice(0)) drop();
    this.finish();
  }

  private forward(entry: { held: LaunchEvent[] | undefined }, event: ConversationEvent): void {
    const launchEvent = toLaunchEvent(event);
    if (launchEvent === undefined) return;
    if (entry.held === undefined) {
      this.stream.write(launchEvent);
      return;
    }
    entry.held.push(launchEvent);
    // Held events count toward the stream's unwritten bound, as written ones do (model-streaming R6).
    this.heldBytes += Buffer.byteLength(sseEvent(launchEvent));
    if (this.heldBytes > SSE_MAX_UNWRITTEN_BYTES) {
      // Logged as controlStream logs its own: a stream ended by the harness is a failure someone must be able to find.
      this.logger.error('stream.slow_reader', {
        route: Routes.agents,
        unwrittenBytes: this.heldBytes,
        error: new Error(
          `the launch stream held ${this.heldBytes.toString()} bytes of re-sent conversations' events, over ${SSE_MAX_UNWRITTEN_BYTES.toString()}; its stream was ended`,
        ),
      });
      this.stream.write({
        type: 'error',
        reason: 'slow_reader',
        detail: `the stream held more than ${SSE_MAX_UNWRITTEN_BYTES.toString()} bytes of re-sent conversations' events before its launch ended, and was ended`,
      });
      this.stream.end();
    }
  }

  private check(): void {
    if (this.live && this.followed.every((f) => f.settled)) this.close();
  }
}

/**
 * A conversation's event as a launch stream carries it (R9 (i)); undefined for one it does not. The switch names
 * every ConversationEvent and has no default: a variant added to the union and not here fails the build
 * (noImplicitReturns, TS7030), so an event of a type the switch does not name cannot be passed to it.
 */
function toLaunchEvent(event: ConversationEvent): LaunchEvent | undefined {
  switch (event.type) {
    case 'message':
    case 'status':
    case 'agent_left':
    case 'model_delta':
    case 'model_done':
      return event;
    // A tool call's lines are the conversation's and the watch's, not a launch's (portal-agent-activity R3).
    case 'tool_start':
    case 'tool_progress':
    case 'tool_done':
    case 'phase':
    case 'announced':
    case 'posted':
    case 'error':
      return undefined;
  }
}

/**
 * Starts a new agent for the recipe on the channel, streaming its phases, then `launched` or `error`. With
 * `follow` (agent-persistence R9 (i)), it then streams each conversation its launch re-sends a user's message in,
 * and ends once every one has settled.
 */
async function launch(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  recipe: string,
  follow: boolean,
  rungs: LaunchRungs,
): Promise<void> {
  let follower: ResentFollower | undefined;
  const stream = controlStream<LaunchEvent>(props, res, { route: Routes.agents, channel: channel.name }, () =>
    follower?.close(),
  );
  if (follow) follower = new ResentFollower(channel, stream, props.logger);
  const write = stream.write;
  try {
    const agent = await props.supervisor.launchNew(
      recipe,
      channel,
      {
        phase: (phase, detail) => {
          write({ type: 'phase', phase, detail });
        },
        announced: (message, resumed) => {
          write({ type: 'announced', message, ...(resumed === undefined ? {} : { resumed }) });
        },
        resent: (conversation, savedAt) => follower?.add(conversation, savedAt),
      },
      rungs,
    );
    write({
      type: 'launched',
      agent: { handle: agent.handle, channel: agent.channel, recipe: agent.recipe.id, image: agent.image.name },
      ...(agent.exposesFiles === true ? { exposesFiles: true } : {}),
    });
    if (follower !== undefined) {
      follower.go();
      await follower.done;
    }
  } catch (error) {
    follower?.close();
    // Refused, not failed (licence-agreement R3): logged at info by the check, never `launch.failed`.
    if (error instanceof LicencesNotAgreed) write(licencesRefusal(error));
    else {
      const reason = classify(error);
      props.logger.error('launch.failed', { channel: channel.name, recipe, reason, error });
      write({ type: 'error', reason, detail: streamDetail(error) });
    }
  }
  // Not in a finally: a throw from the catch above (its log record's append failing) is cut (controlStream says why).
  stream.end();
}

/**
 * Starts every member of the team on the channel (collaborating-agents R5), streaming each member, its phases and
 * its `launched`, then `team_launched` or `error`; on error the members already started have been stopped. With
 * `follow`, the conversations the members' re-sends start after `team_launched` are streamed as a recipe's are.
 */
async function launchTeam(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  team: string,
  follow: boolean,
  rungs: LaunchRungs,
): Promise<void> {
  let follower: ResentFollower | undefined;
  const stream = controlStream<LaunchEvent>(props, res, { route: Routes.agents, channel: channel.name }, () =>
    follower?.close(),
  );
  if (follow) follower = new ResentFollower(channel, stream, props.logger);
  const launched = await streamTeamLaunch(props, channel, team, stream.write, rungs, (conversation, savedAt) =>
    follower?.add(conversation, savedAt),
  );
  if (launched && follower !== undefined) {
    // The members' re-sends are released after team_launched, in the same tick launchTeam returns from (R9 (e)): only
    // now is every one added, so the follower goes live here — going live at team_launched found none to follow and
    // ended the stream there (found by p20-b's first recorded run, 2026-09-29).
    follower.go();
    await follower.done;
  } else follower?.close();
  // Not in a finally: a throw from streamTeamLaunch (its log record's append failing) is cut (controlStream says why).
  stream.end();
}

/**
 * The team's launch on the channel, each event given to `write` as `POST /v1/agents` streams it: each member, its phases
 * and its `launched`, then `team_launched`, or one `error` (a licence refusal, logged at info by its check; an API
 * document's refusal, however the supervisor fails the team with it, logged once at error by the registry that refused
 * it and nowhere else at error; any other failure logged here as `launch.failed`). Resolves true after `team_launched`.
 * `resent` takes each re-sent conversation (agent-persistence R9 (i)). Also the launch `POST /v1/apps/run` performs
 * (docs/plans/archive/applications.md R60).
 */
export async function streamTeamLaunch(
  props: Pick<DaemonServerProps, 'supervisor' | 'logger' | 'apiCalls'>,
  channel: Channel,
  team: string,
  write: (event: LaunchEvent) => void,
  rungs: LaunchRungs,
  resent: (conversation: string, savedAt: string) => void = () => undefined,
): Promise<boolean> {
  const summary = (agent: OnlineAgent): AgentSummary => ({
    handle: agent.handle,
    channel: agent.channel,
    recipe: agent.recipe.id,
    image: agent.image.name,
  });
  try {
    await props.supervisor.launchTeam(
      team,
      channel,
      {
        member: (name, recipe) => {
          write({ type: 'member', name, recipe });
        },
        phase: (phase, detail) => {
          write({ type: 'phase', phase, detail });
        },
        announced: (message, resumedFrom) => {
          write({ type: 'announced', message, ...(resumedFrom === undefined ? {} : { resumed: resumedFrom }) });
        },
        // An application's API member is whole only once its document is good (docs/plans/chat.md, design 5.3).
        joined: (agent) => props.apiCalls.joined(agent.channel, agent.handle),
        launched: (agent) => {
          write({
            type: 'launched',
            agent: summary(agent),
            ...(agent.exposesFiles === true ? { exposesFiles: true } : {}),
          });
        },
        teamLaunched: (agents) => {
          write({ type: 'team_launched', team, agents: agents.map(summary) });
        },
        resent,
      },
      rungs,
    );
    return true;
  } catch (error) {
    // Refused, not failed (licence-agreement R3), as a recipe's launch is.
    if (error instanceof LicencesNotAgreed) write(licencesRefusal(error));
    else {
      const reason = classify(error);
      // An API document's refusal, bare or as the cause of the team's failure, was logged once, at error, by the registry
      // that refused it (or is no error, the daemon's stop), and its rollback below an error by the supervisor.
      if (apiRefusalOf(error) === undefined)
        props.logger.error('launch.failed', { channel: channel.name, team, reason, error });
      write({ type: 'error', reason, detail: streamDetail(error) });
    }
    return false;
  }
}

/**
 * `POST /v1/channel/space` (agent-files R3a): the space made ready — the runtime and an image, each a `phase` — then
 * `space_ready` with its usage and the cloud-granted agents its files may reach (R7), or `error`.
 */
async function channelSpace(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  recipe: string | undefined,
  rungs: LaunchRungs,
  caller: Caller,
): Promise<void> {
  const opened = controlStream<SpaceEvent>(
    props,
    res,
    { route: Routes.channelSpace, channel: channel.name },
    () => undefined,
    appKeyOf(caller),
  );
  // An application key's upload offers it the licences it is refused for (docs/plans/chat.md, the route table).
  const stream = { ...opened, write: offering(props, caller, opened.write) };
  try {
    const ready = await props.supervisor.prepareSpace(
      channel,
      recipe,
      {
        phase: (phase, detail) => {
          stream.write({ type: 'phase', phase, detail });
        },
      },
      rungs,
    );
    stream.write({ type: 'space_ready', channel: channel.name, ...ready });
  } catch (error) {
    // Refused, not failed (licence-agreement R3): the message after it would launch a recipe not agreed to.
    if (error instanceof LicencesNotAgreed) {
      stream.write(licencesRefusal(error));
      stream.end();
      return;
    }
    const reason = classify(error);
    // A space asked for on a channel nobody reads is the user's mistake; any other failure is the space's.
    if (reason === 'bad_request')
      props.logger.warn('files.space_refused', { channel: channel.name, detail: (error as Error).message });
    else props.logger.error('files.space_failed', { channel: channel.name, recipe: recipe ?? null, reason, error });
    stream.write({ type: 'error', reason, detail: streamDetail(error) });
  }
  // Not in a finally: a throw from the catch above (its log record's append failing) is cut (controlStream says why).
  stream.end();
}

/**
 * `GET /v1/channel/files/<id>` (agent-files R12a): a returned file, copied out of the space again and streamed while
 * its size and sha256 are checked against the record; a file changed since the reply ends one byte short. 404 for an
 * id no reply recorded; 409 when its entry is refused before a byte is sent.
 */
/**
 * Waits until a backpressured response has room (`drain`) or is gone (`close`), and removes the wait it did not need,
 * with the `error` listener `events.once` adds beside each: before A12 of 2026-11-30 each wait left its `close`
 * listener on the response, and a long download passed MaxListeners. Rejects with the response's error.
 */
export async function drainOrClose(res: EventEmitter): Promise<void> {
  const done = new AbortController();
  try {
    await Promise.race([once(res, 'drain', { signal: done.signal }), once(res, 'close', { signal: done.signal })]);
  } finally {
    done.abort();
  }
}

/**
 * `HEAD` of a returned file: 200 when a space or the saved files hold its record, the same 404 a `GET` would answer
 * otherwise, and no body either way (files-tab-redesign R4, Q8: the cloud's list says `gone` for a file the daemon no
 * longer has, asked without reading a byte).
 */
async function held(props: DaemonServerProps, res: ServerResponse, id: string): Promise<void> {
  const known = props.files.knows(id) || (await props.savedFiles.knows(id));
  res.writeHead(known ? 200 : 404, { 'cache-control': 'no-store' });
  res.end();
}

async function download(props: DaemonServerProps, res: ServerResponse, id: string): Promise<void> {
  // An object, not a `let`: TypeScript's narrowing cannot see this flag set inside the `begin` callback across the
  // `await` below, and otherwise treats `!begun.value` as always true (a false positive, confirmed with a minimal
  // repro under this tsconfig: a `let begun = false` mutated only in an object-literal callback argument is
  // narrowed to its literal initializer for the rest of the function).
  const begun = { value: false };
  const closed = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) closed.abort(new Error('the reader hung up'));
  });
  const sink: DownloadSink = {
    begin: ({ size }) => {
      begun.value = true;
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(size),
        'cache-control': 'no-store',
      });
    },
    write: async (chunk) => {
      if (res.destroyed || chunk.length === 0) return;
      if (!res.write(chunk)) await drainOrClose(res);
    },
  };
  // The spaces first; an id none of them knows is looked for in the saved files of a channel that has no space now
  // (image-generation R39): a past reply's file answers across a restart before its team is launched again.
  const live = await props.files.download(id, sink, closed.signal);
  const result =
    !live.ok && live.reason === 'unknown' ? await props.savedFiles.download(id, sink, closed.signal) : live;
  if (result.ok) {
    res.end();
    return;
  }
  if (!begun.value) {
    sendJson(res, result.reason === 'unknown' ? 404 : 409, {
      error: result.rule,
      reason: result.reason === 'unknown' ? 'not_found' : 'file_refused',
    });
    return;
  }
  // Cut short before its last byte: what was written is flushed, then the connection is cut, so the reader sees a
  // body shorter than its length (a destroy alone can drop the headers and bytes still buffered).
  if (!res.destroyed)
    await new Promise<void>((resolve) =>
      res.write(Buffer.alloc(0), () => {
        resolve();
      }),
    );
  res.destroy();
}

/**
 * `DELETE /v1/channel/files/<id>` (docs/plans/archive/files-delete-rename.md R14, R17, R18, R20): the returned file `id`
 * deleted from its channel's space, or else from the saved files of a channel with no space now. 200
 * {@link FileDeleteResponse}; 404 `not_found` for an id of any other shape or one nothing knows, a second delete
 * included; 409 `busy` when the space's lock stays held; 500 `failed` when the removal fails (logged
 * `files.delete_failed`). A live delete on a channel whose team persists its files, or whose promoted generation
 * saved files (a space outlives its persisted channel at a stop's tail; the delta review D-M1), is recorded in the
 * saved state —
 * a failure of that record logged `files.delete_record_failed`, the delete still answered 200 — and a checkpoint asked
 * of the channel's running persisted channel (R18), before it answers.
 */
async function deleteFile(props: DaemonServerProps, res: ServerResponse, id: string): Promise<void> {
  const notFound = (): void => {
    sendJson(res, 404, { error: `no returned file ${id}`, reason: 'not_found' });
  };
  if (!RETURNED_FILE_ID.test(id)) {
    notFound();
    return;
  }
  try {
    const live = await props.files.deleteReturned(id);
    if (live.ok) {
      const { channel, ids, path, size, sha256 } = live;
      // The file is gone from the space: a failure to record it is logged and the delete still answered, the
      // checkpoint asked below shedding its bytes (the short review of 2026-12-06, CR-L5).
      // Recorded while the team persists its files or the promoted generation saved some (CR-M2, D-M1).
      await props.savedFiles
        .recordLive({ channel, ids, path, size, sha256 }, props.supervisor.persistsFiles(channel))
        .catch((error: unknown) => {
          props.logger.error('files.delete_record_failed', { channel, ids, error });
        });
      // R18: a running persisted channel's next whole save then holds none of the file's bytes.
      props.supervisor.checkpointChannel(channel);
      const answer: FileDeleteResponse = { deleted: ids, bytes: live.bytes };
      sendJson(res, 200, answer);
      return;
    }
    if (live.reason !== 'unknown') {
      sendJson(res, live.reason === 'busy' ? 409 : 500, { error: live.rule, reason: live.reason });
      return;
    }
    const saved = await props.savedFiles.delete(id);
    if (!saved.ok) {
      notFound();
      return;
    }
    const answer: FileDeleteResponse = { deleted: saved.ids, bytes: saved.bytes };
    sendJson(res, 200, answer);
  } catch (error) {
    props.logger.error('files.delete_failed', { id, error });
    sendJson(res, 500, { error: error instanceof Error ? error.message : String(error), reason: 'failed' });
  }
}

/**
 * `POST /v1/state/reset` (agent-persistence R5, R16): the selector checked before any path is formed; without `user`,
 * a reset answered as JSON — 200 with what it removed, or 409 `{error, reason}` removing nothing; with `user`, the
 * per-user erase, refused 409 the same way before it begins, else answered as a stream of StateEraseEvent.
 */
async function stateReset(props: DaemonServerProps, res: ServerResponse, raw: unknown): Promise<void> {
  const body = closedBody(raw, ['all', 'channel', 'name', 'team', 'user', 'notes']);
  if (body['notes'] !== undefined) {
    await notesResetJson(props, res, body);
    return;
  }
  const { selector, channel, user } = stateResetSelector(body);
  if (user === undefined) {
    await stateResetJson(props, res, selector);
    return;
  }
  // stateResetSelector's invariant (exactly one of all and channel) makes this equivalent to checking all===true.
  if (channel === undefined) throw new BadRequest('user= needs channel=: a user ID names a person only on one channel');
  const userProblem = userIdProblem(user, { isDefault: false });
  if (userProblem !== undefined) throw new BadRequest(userProblem);
  await stateEraseStream(props, res, selector, user, channel);
}

/**
 * The checked selector of `POST /v1/state/reset` (R5), and the channel and user it read: every path checked before
 * any is formed. Extracted from stateReset to keep its cognitive complexity within bound.
 */
function stateResetSelector(body: { readonly [key: string]: unknown }): {
  readonly selector: StateSelector;
  readonly channel: string | undefined;
  readonly user: string | undefined;
} {
  const all = body['all'];
  if (all !== undefined && all !== true) throw new BadRequest('all must be true when given');
  const channel = optionalString(body, 'channel');
  const name = optionalString(body, 'name');
  const team = optionalString(body, 'team');
  const user = optionalString(body, 'user');
  checkStateResetCombination(all === true, channel, name, team);
  const problem = selectorProblem({
    ...(channel === undefined ? {} : { channel }),
    ...(name === undefined ? {} : { name }),
    ...(team === undefined ? {} : { team }),
  });
  if (problem !== undefined) throw new BadRequest(problem);
  const selector: StateSelector =
    all === true
      ? { all: true }
      : {
          channel: present(channel, 'channel'),
          ...(name === undefined ? {} : { name }),
          ...(team === undefined ? {} : { team }),
        };
  return { selector, channel, user };
}

/** `all`, `channel`, `name` and `team` name exactly one reset: all alone, or a channel with an optional name and team. */
function checkStateResetCombination(
  all: boolean,
  channel: string | undefined,
  name: string | undefined,
  team: string | undefined,
): void {
  if (all === (channel !== undefined)) throw new BadRequest('a reset names exactly one of all and channel');
  if (all && (name !== undefined || team !== undefined)) throw new BadRequest('all names nothing else');
  if (team !== undefined && name === undefined) throw new BadRequest('team= needs name=');
}

/**
 * `POST /v1/state/reset` with `notes` (docs/plans/archive/team-notes.md R15): alone, a team's id checked before any path is
 * formed; answered as a reset is — 200 with what it removed, or 409 `online` or `nothing_matches`.
 */
async function notesResetJson(
  props: DaemonServerProps,
  res: ServerResponse,
  body: { readonly [key: string]: unknown },
): Promise<void> {
  if (Object.keys(body).length !== 1) throw new BadRequest('notes names nothing else');
  const team = body['notes'];
  if (typeof team !== 'string' || !NOTES_TEAM_ID.test(team))
    throw new BadRequest(`notes: ${JSON.stringify(team)} is not a team's id`);
  const reset = await props.supervisor.state.resetNotes(team);
  if (!reset.ok) {
    sendJson(res, 409, { error: reset.detail, reason: reset.reason });
    return;
  }
  const answer: StateResetResponse = { removed: reset.removed };
  sendJson(res, 200, answer);
}

/** `POST /v1/state/reset` without `user` (R5): a whole reset, answered as JSON — 200 with what it removed, or 409. */
async function stateResetJson(props: DaemonServerProps, res: ServerResponse, selector: StateSelector): Promise<void> {
  const reset = await props.supervisor.state.reset(selector);
  // With a channel's files go the ones people sent it that still wait, though nothing else is saved there (applications
  // R81a): never for one agent's reset, nor while the channel is online.
  const uploads = reset.ok || reset.reason === 'nothing_matches' ? await props.uploads.reset(selector) : [];
  if (!reset.ok && uploads.length === 0) {
    sendJson(res, 409, { error: reset.detail, reason: reset.reason });
    return;
  }
  const answer: StateResetResponse = { removed: [...(reset.ok ? reset.removed : []), ...uploads] };
  sendJson(res, 200, answer);
}

/**
 * `POST /v1/state/reset` with `user` (R16): the per-user erase, refused 409 before it begins, else streamed as
 * StateEraseEvent. Extracted from stateReset to keep its cognitive complexity within bound.
 */
async function stateEraseStream(
  props: DaemonServerProps,
  res: ServerResponse,
  selector: StateSelector,
  user: string,
  channel: string,
): Promise<void> {
  const prepared = await props.supervisor.state.prepareErase(
    selector as { readonly channel: string; readonly name?: string; readonly team?: string },
    user,
  );
  // What this person sent that still waits is theirs alone, unlike a file a message has shared: it goes though nothing
  // else of theirs is saved (applications R81a).
  const waiting = props.uploads.holds(channel, user);
  if (!prepared.ok && (prepared.reason !== 'nothing_matches' || !waiting)) {
    sendJson(res, 409, { error: prepared.detail, reason: prepared.reason });
    return;
  }
  const stream = controlStream<StateEraseEvent>(props, res, { route: Routes.stateReset, channel }, () => undefined);
  try {
    // Settled, not thrown: a file the disk will not let go must not keep the rest, which run() alone erases and whose
    // agents it alone gives back. Its failure is said in place of the end.
    const [uploads] = await Promise.allSettled([props.uploads.forget({ channel, user })]);
    if (uploads.status === 'fulfilled')
      for (const each of uploads.value) stream.write({ type: 'uploads_erased', ...each });
    const write = (event: StateEraseEvent): void => {
      if (event.type !== 'erase_done' || uploads.status === 'fulfilled') stream.write(event);
    };
    if (prepared.ok) await prepared.run(write);
    else write({ type: 'erase_done' });
    if (uploads.status === 'rejected') throw uploads.reason;
  } catch (error) {
    const reason = classify(error);
    props.logger.error('state.erase_run_failed', { channel, reason, error });
    stream.write({ type: 'error', reason, detail: error instanceof Error ? error.message : String(error) });
  }
  // Not in a finally: a throw from the catch above (its log record's append failing) is cut (controlStream says why).
  stream.end();
}

/**
 * `GET` and `POST /v1/approvals/<id>` (extension-modules R12 (b)–(e)). Both check the id first — 404 `unknown`,
 * `expired` or `agent_gone` — then `POST` its body (400) and its `sha256` (409 `mismatch`), all before a stream begins;
 * each refusal performs nothing. Otherwise `GET` answers the request as JSON, and `POST` takes it, performs exactly the
 * approved call, and streams as `POST /v1/conversations` does: heartbeats while the call runs, then the result
 * message's `posted` event and its conversation's events — or, when the result cannot be given, an `error` event.
 */
async function approvalRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
): Promise<void> {
  const read = /^[0-9a-f]{16}$/.test(id)
    ? props.supervisor.readApproval(id)
    : ({ ok: false, reason: 'unknown' } as const);
  if (!read.ok) {
    sendJson(res, 404, { error: `approval ${id.slice(0, 32)}: ${read.reason}`, reason: read.reason });
    return;
  }
  if (req.method === 'GET') {
    sendJson(res, 200, read.request);
    return;
  }
  const body = closedBody(await readJson(req), ['sha256']);
  if (body['sha256'] !== read.request.sha256) {
    sendJson(res, 409, { error: `approval ${id}: the sha256 sent is not the request's`, reason: 'mismatch' });
    return;
  }
  // The body was read after the first check: another approval of the id may have taken it meanwhile (R12 (c): once).
  const run = props.supervisor.approve(id);
  if (!run.ok) {
    sendJson(res, 404, { error: `approval ${id}: ${run.reason}`, reason: run.reason });
    return;
  }
  // A property, not a `let` (prefer-const): see conversation()'s unwatch for why.
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const stream = controlStream<ConversationEvent>(
    props,
    res,
    { route: Routes.approvals, channel: run.request.channel },
    () => unwatch.fn?.(),
  );
  const outcome = await run.perform();
  const delivered = run.deliver(outcome);
  if (!delivered.ok) {
    stream.write({ type: 'error', reason: delivered.reason, detail: delivered.detail });
    stream.end();
    return;
  }
  const { message, channel } = delivered;
  // A reader that hung up while the call ran has its stream over already: a watch begun now would never be removed.
  if (stream.ended()) return;
  unwatch.fn = channel.watch(message.conversation, stream.write);
  stream.write({ type: 'posted', message, working: channel.working(message.conversation) });
}

/**
 * Everything on one channel, the models' output included, streamed to a watcher until it hangs up or falls behind; for
 * an application key, `key`, also until the key ends (docs/plans/chat.md, design 5.5 point 3; ruling R10). Given
 * `user`, for the key of an application with an API (R5), only what is known to be that user's ({@link watchedBy}).
 */
function watchChannel(
  props: DaemonServerProps,
  res: ServerResponse,
  channel: Channel,
  key?: AppKey,
  user?: string,
): void {
  // A property, not a `let` (prefer-const): see conversation()'s unwatch for why.
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const stream = controlStream<WatchEvent>(
    props,
    res,
    { route: Routes.channel, channel: channel.name },
    () => unwatch.fn?.(),
    key,
  );
  // The one place an event of the channel is sent to this watcher: what the channel publishes, and what is told it at
  // its start, both pass it, so a kind of event added later is sent to such a key only once it is decided to be its own.
  const send = (event: WatchEvent): void => {
    if (user === undefined || watchedBy(event, user, (conversation) => channel.askerOf(conversation)))
      stream.write(event);
  };
  unwatch.fn = channel.watchAll(send);
  send({ type: 'watching', channel: channel.name, agents: channel.handles() });
  // The tool calls running now, in this same turn so no event of theirs comes between (the web plan live-reconnect.md R7).
  for (const event of channel.openTools()) send(event);
}

/**
 * The channel's stream for a session key (chat part 2, T7; R5, R122): only what is its own person's, whom the key itself
 * names and nothing can leave out (a missing person would skip the filter), each event built by SessionContent; ended
 * with the key.
 */
function watchChannelAs(props: DaemonServerProps, res: ServerResponse, channel: Channel, key: SessionKey): void {
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const streamRoute = { route: Routes.channel, channel: channel.name };
  const stream = controlStream<WatchEvent>(
    props,
    res,
    streamRoute,
    () => unwatch.fn?.(),
    key,
    watchShape(props, streamRoute),
  );
  const person = key.user;
  const send = (event: WatchEvent): void => {
    if (watchedBy(event, person, (conversation) => channel.askerOf(conversation))) stream.write(event);
  };
  unwatch.fn = channel.watchAll(send);
  send({ type: 'watching', channel: channel.name, agents: channel.handles() });
  for (const event of channel.openTools()) send(event);
}

/**
 * The welcome's team fields: its team's spaces mounted in its container (model-training-team R29), only for a member
 * of one; and its team's note kinds (docs/plans/archive/team-notes.md R12), only for a member launched with a team that
 * declares them.
 */
function teamWelcome(agent: OnlineAgent): Pick<OnlineAgent, 'spaces' | 'notes'> {
  return {
    ...(agent.spaces === undefined ? {} : { spaces: agent.spaces }),
    ...(agent.notes === undefined ? {} : { notes: agent.notes }),
  };
}

/** An agent's long-lived channel stream: its welcome, then deliveries and heartbeats. */
function agentStream(props: DaemonServerProps, res: ServerResponse, token: string, base: string): void {
  const write = (event: AgentStreamEvent): void => {
    if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
  };
  // Connect before sending headers: a refused connection must still be able
  // to answer with its 400.
  const agent = props.supervisor.connect(
    token,
    base,
    (delivery) => {
      write({ type: 'delivery', delivery });
    },
    // Each raise of its channel space's bounds (docs/plans/archive/film-crew.md R32).
    (bounds) => {
      write({ type: 'bounds', ...bounds });
    },
  );
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  write({
    type: 'welcome',
    handle: agent.handle,
    channel: agent.channel,
    // The daemon's run id (docs/plans/archive/film-crew.md R4a).
    run: props.runId,
    tools: agent.tools,
    prompt: agent.recipe.prompt,
    guidance: agent.guidance,
    // A persisted agent is told so (its ack then follows its background work) and when it resumed (agent-persistence R8, R10).
    ...(agent.persist === undefined ? {} : { persist: agent.persist }),
    ...(agent.resumed === undefined ? {} : { resumed: agent.resumed }),
    // Its granted module tools (extension-modules R10): [] for none.
    modules: agent.modules,
    // Its launch grant (patterns-phase-3 R29), only when its recipe has one.
    ...(agent.launch === undefined ? {} : { launch: agent.launch }),
    // Its call turns may consult (patterns-phase-3 R33), only when its recipe says so.
    ...(agent.nestedCalls === true ? { nestedCalls: true } : {}),
    // Its consults name one member each (docs/plans/archive/nonneural-3d-modeler.md R15a), only when its recipe says so.
    ...(agent.singleConsult === true ? { singleConsult: true } : {}),
    // Its reply's named fields (docs/plans/archive/image-generation.md R34), only when its recipe has them.
    ...(agent.answerSchema === undefined ? {} : { answerSchema: agent.answerSchema }),
    // Its call turns offer no pass and their frame says a consult to it is always its answer (agent-calls R4 as
    // amended 2026-10-31), only when its recipe says so. Missed here when the amendment landed — the welcome the
    // image reads is this record, and without the flag its call turns offered pass, which the modeler's model
    // then took (the modeler-3d suite's first recorded run, 2026-11-01).
    ...(agent.noPass === true ? { noPass: true } : {}),
    // The most tokens one of its model calls may ask for (docs/plans/archive/nonneural-3d-modeler.md R26(e)), only when its
    // recipe names it; the image takes DEFAULT_MAX_TOKENS otherwise.
    ...(agent.maxTokens === undefined ? {} : { maxTokens: agent.maxTokens }),
    // Its recipe's bound on one model call, when it names one, and its chat model's window (docs/plans/archive/coding-agent.md
    // R4): the SDK bounds each call by the first, and an image's own loop sizes its prompt by the second.
    ...(agent.chatTimeoutMs === undefined ? {} : { chatTimeoutMs: agent.chatTimeoutMs }),
    ...(agent.contextSize === undefined ? {} : { contextSize: agent.contextSize }),
    // A loop image's chat model's two silence bounds (coding-agent R4), from which its loop sizes its own timeouts.
    ...(agent.firstChunkBoundMs === undefined ? {} : { firstChunkBoundMs: agent.firstChunkBoundMs }),
    ...(agent.idleBoundMs === undefined ? {} : { idleBoundMs: agent.idleBoundMs }),
    // A folder image's task bounds (docs/plans/archive/coding-agent.md R14), for its task loop.
    ...(agent.folderTask === undefined ? {} : { folderTask: agent.folderTask }),
    // A coding team member's session bounds (docs/plans/archive/coding-team.md R34), for its sessions. Missed here when R34's
    // welcome field landed: every member session then failed at its first consult (A29's first studio run, 2026-11-27).
    ...(agent.memberTask === undefined ? {} : { memberTask: agent.memberTask }),
    ...teamWelcome(agent),
    // Its channel file space's bounds as it joins (docs/plans/archive/film-crew.md R32): the defaults until a `size` call.
    bounds: props.supervisor.boundsFor(token),
  });
  // The member an application names to serve its API is asked for its document, and no other agent is sent a call.
  const refused = attachApiMember(props, token, agent, write);
  const heartbeat = setInterval(() => {
    write({ type: 'heartbeat' });
  }, props.heartbeatMs);
  res.socket?.setKeepAlive(true);
  res.once('close', () => {
    clearInterval(heartbeat);
    // Every call it held is answered at once, before the agent leaves its channel.
    props.apiCalls.left(token);
    props.supervisor.disconnect(token);
  });
  // A second agent of the member that serves an application's API is let go (R33): its stream ends, the registry logged
  // why, and the close above takes it off its channel as any agent's stream closing does.
  if (refused !== undefined) res.end();
}

function bearer(req: IncomingMessage): string | undefined {
  return /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength;
    if (size > MAX_BODY_BYTES) throw new BadRequest(`body exceeds ${MAX_BODY_BYTES.toString()} bytes`);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequest('body is not valid JSON');
  }
}

function closedBody(body: unknown, keys: readonly string[]): { readonly [key: string]: unknown } {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new BadRequest('body must be a JSON object');
  const extra = Object.keys(body).filter((k) => !keys.includes(k));
  if (extra.length > 0) throw new BadRequest(`unknown field(s): ${extra.join(', ')}`);
  return body as { readonly [key: string]: unknown };
}

/** A consult's requests: 1 or more `{to, text}`, `to` a non-empty string, `text` a string (an empty one is the channel's empty_text). */
function callRequests(value: unknown): CallRequest[] {
  if (!Array.isArray(value) || value.length === 0)
    throw new BadRequest('requests must be a non-empty array of {to, text}');
  return value.map((request: unknown) => {
    const r = closedBody(request, ['to', 'text']);
    const text = r['text'];
    if (typeof text !== 'string') throw new BadRequest("each request's text must be a string");
    if (text.length > MAX_TEXT_CHARS)
      throw new BadRequest(`a request's text exceeds ${MAX_TEXT_CHARS.toString()} characters`);
    return { to: nonEmptyString(r, 'to'), text };
  });
}

/** Exactly one of `text` (a non-empty answer) and `pass` (a reason, a string) (R5). */
function callAnswer(body: { readonly [key: string]: unknown }): CallAnswer {
  const hasText = body['text'] !== undefined;
  const hasPass = body['pass'] !== undefined;
  if (hasText === hasPass) throw new BadRequest('an answer carries exactly one of text and pass');
  if (hasText) return { text: nonEmptyString(body, 'text') };
  const pass = body['pass'];
  if (typeof pass !== 'string' || pass.length > MAX_TEXT_CHARS)
    throw new BadRequest(`pass must be a reason, a string of at most ${MAX_TEXT_CHARS.toString()} characters`);
  return { pass };
}

function nonEmptyString(body: { readonly [key: string]: unknown }, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) throw new BadRequest(`${key} must be a non-empty string`);
  if (value.length > MAX_TEXT_CHARS) throw new BadRequest(`${key} exceeds ${MAX_TEXT_CHARS.toString()} characters`);
  return value;
}

/** Absent means "not given"; present must be a non-empty string. */
function optionalString(body: { readonly [key: string]: unknown }, key: string): string | undefined {
  return body[key] === undefined ? undefined : nonEmptyString(body, key);
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

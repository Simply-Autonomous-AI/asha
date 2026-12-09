// The daemon's HTTP server: the control API (CLI → daemon) and the agent API
// (container → daemon), on one loopback listener. Every request passes the
// guard first — its Host and Origin headers, then the control credential
// (`/v1/…`) or an agent token (`/agent/…`) — before any route runs. Four routes are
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
  type FileDeleteResponse,
} from '../shared/protocol.js';
import type { SizeResponse, SpaceResponse } from '../shared/allowance.js';
import { present } from '../shared/assert-present.js';
import { byCodeUnit } from '../shared/order.js';
import { traceIdFor } from '../shared/trace-id.js';
import { SSE_CONTENT_TYPE, SSE_HEARTBEAT, SSE_MAX_UNWRITTEN_BYTES, sseEvent } from '../shared/sse.js';
import type { WorkflowsResponse } from '../shared/workflow.js';
import {
  AgentRequestInvalid,
  AgentStartFailed,
  ChannelStopFailed,
  TeamLaunchFailed,
  classify,
  type AgentSupervisor,
  type OnlineAgent,
} from './agents/index.js';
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
import { appChannel, type AppRuns } from './apps/run.js';
import { LicencesNotAgreed, LicencesRequestInvalid, parseLicencesRequest } from './licences/index.js';
import { OpenAiRequestInvalid, errorBody, modelsBody } from './model-gateway/openai.js';
import { intervalEvery, serveChatCompletion, type ChatAnswer } from './model-gateway/serve.js';
import type { ApiFamily, RefusalLog, RefusalReason } from './refusal-log/index.js';
import type { RepoRoutes } from './repo/routes.js';
import type { InstallRoute } from './workspace/route.js';
import { TraceRequestInvalid, parseOtlpTraces, receiveSpans, type TraceFileWriter } from './traces/index.js';

export interface DaemonServerProps {
  readonly supervisor: AgentSupervisor;
  readonly channels: Channels;
  /** The channel file spaces: the space, upload and download routes (docs/plans/archive/agent-files.md R3a, R12a). */
  readonly files: FileSpaces;
  /**
   * A returned file of a channel with no space in this run, read from its saved files (files/saved.ts;
   * docs/plans/image-generation.md R39): what `GET /v1/channel/files/<id>` answers from once the spaces know no such id,
   * and what `DELETE` of it deletes from, or records a live delete in (docs/plans/files-delete-rename.md R17).
   */
  readonly savedFiles: Pick<SavedDownloads, 'download' | 'delete' | 'recordLive' | 'knows'>;
  readonly logger: Logger;
  readonly version: string;
  /** Fingerprint of the compiled code this daemon runs. */
  readonly build: string;
  /** When the daemon started, ISO 8601. */
  readonly startedAt: string;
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
  /** The applications' pages, read at the daemon's start (docs/plans/applications.md, Version 1, R56). */
  readonly apps: Pick<AppsServer, 'file'>;
  /** The applications' control routes' logic (R58 to R60; src/daemon/apps/run.ts). */
  readonly appRuns: Pick<AppRuns, 'list' | 'run' | 'check' | 'start'>;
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
  /** The two repository routes' work (docs/plans/archive/coding-agent.md R12, R20; src/daemon/repo/routes.ts). */
  readonly repo: Pick<RepoRoutes, 'copyIn' | 'copyOut'>;
  /** A workspace team's install route's work (docs/plans/coding-team.md R36; src/daemon/workspace/route.ts). */
  readonly install: Pick<InstallRoute, 'install'>;
  /** The jobs routes' answers (docs/plans/archive/resource-scheduler.md R24, R25, R30; src/daemon/jobs/service.ts). */
  readonly jobs: Pick<JobService, 'start' | 'status' | 'cancel' | 'discard' | 'collect' | 'controlCancel'>;
  /** The run-model routes' answers (docs/plans/model-training-team.md R33; src/daemon/run-models/service.ts). */
  readonly runModels: Pick<RunModelService, 'post' | 'delete'>;
  /** The dataset stage's and search's answers (docs/plans/model-training-team.md R20; src/daemon/datasets/index.ts). */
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

/**
 * A request's path without its query, which can carry a user ID (the upload route's `user=`): what a log record names.
 * A server's request always has its url, as route() says.
 */
function pathOf(req: IncomingMessage): string {
  return present(present(req.url, 'the request URL').split('?')[0], 'request path');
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
    route(props, req, res).catch((error: unknown) => {
      requestFailed(props, req, res, error);
    });
  });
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
  // (docs/plans/openai-compatible-endpoint.md R14); every other route as it always has.
  const openAi = OPENAI_PATHS.has(pathOf(req));
  if (res.headersSent) res.destroy(error as Error);
  else {
    const refusal = clientRefusal(error);
    if (refusal !== undefined) {
      sendJson(res, refusal.status, openAi ? errorBody(refusal.status, refusal.code, refusal.message) : refusal.body);
      return;
    }
    const message = 'internal error; see the daemon log';
    sendJson(res, 500, openAi ? errorBody(500, 'internal_error', message) : { error: message });
  }
  try {
    props.logger.error('http.handler_failed', { method: req.method, url: pathOf(req), error });
  } catch {
    // Already said: the log echoed the record on stderr with `unwritten`, why its file could not take it (log.ts).
  }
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
    error instanceof TraceRequestInvalid
  ))
    return undefined;
  const status = error instanceof ChannelRequestInvalid ? 409 : 400;
  if (error instanceof CallRefused)
    return { status, code: error.reason, message: error.message, body: { error: error.message, reason: error.reason } };
  return { status, code: 'invalid_request', message: error.message, body: { error: error.message } };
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
};

function apiFamily(path: string): ApiFamily {
  if (path === '/v1' || path.startsWith('/v1/')) return 'v1';
  if (path === '/agent' || path.startsWith('/agent/')) return 'agent';
  return 'other';
}

/**
 * Refuses a request that fails the guard, logging it, and answers why; returns
 * undefined when it passes. In order: `Host` must be exactly the daemon's
 * loopback address (or, on `/agent/`, the containers' name for the host) with
 * its port; an `Origin`, when sent, must be the daemon's own; then `/v1/`
 * needs the control credential and `/agent/` a live agent token, each only as
 * `Authorization: Bearer`. Nothing else about the request is read first.
 */
function guard(props: DaemonServerProps, req: IncomingMessage, api: ApiFamily): RefusalReason | undefined {
  const port = props.port();
  const local = [`127.0.0.1:${port.toString()}`, `localhost:${port.toString()}`];
  const hosts = api === 'agent' ? [...local, `${props.agentHostAddress}:${port.toString()}`] : local;
  const host = req.headers.host;
  if (host === undefined || !hosts.includes(host)) return 'host_forbidden';
  const origin = req.headers.origin;
  if (
    origin !== undefined &&
    origin !== `http://127.0.0.1:${port.toString()}` &&
    origin !== `http://localhost:${port.toString()}`
  )
    return 'origin_forbidden';
  if (api === 'v1') {
    const presented = bearer(req);
    if (presented === undefined) return 'credential_missing';
    if (!sameSecret(presented, props.credential)) return 'credential_invalid';
  }
  if (api === 'agent') {
    const token = bearer(req);
    if (token === undefined) return 'token_missing';
    // A Map lookup hashes the presented string, so its timing does not reveal how much of a token matched.
    if (!props.supervisor.isAgentToken(token)) return 'token_invalid';
  }
  return undefined;
}

/** Constant-time comparison; a length mismatch is a mismatch. */
function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function route(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  // The scheme is never used (only .pathname and .searchParams are read below): https avoids sonarjs flagging a
  // literal http:// it would never connect over, as a plain parsing base for the path Node already received. A server's
  // request always has its url (Node sets it from the request line): present() says so, routing no path it never named.
  const url = new URL(present(req.url, 'the request URL'), 'https://daemon');
  // String(), not `?? ''`: req.method is undefined only in cases Node itself never produces, and this must render
  // exactly as the old implicit coercion did ("undefined ..."), matching no route, so a request like that still
  // falls through to the 404 that names it, rather than silently becoming " ..." and matching nothing for a
  // different-looking reason.
  const key = `${String(req.method)} ${url.pathname}`;

  const api = apiFamily(url.pathname);
  const refused = guard(props, req, api);
  if (refused !== undefined) {
    refuse(props, req, res, url, api, refused);
    return;
  }

  if (api === 'other') {
    serveStaticFile(props, req, res, url, key);
    return;
  }

  if (api === 'v1' && props.stopping()) {
    // reason: what tells the CLI a stopping daemon from an absent one (debt-paydown R15).
    sendJson(res, 503, { error: 'the daemon is stopping', reason: 'stopping' });
    return;
  }

  // extension-modules R12 (b): a pending approval request, and its approval.
  if (url.pathname.startsWith(`${Routes.approvals}/`) && (req.method === 'GET' || req.method === 'POST')) {
    await approvalRoute(props, req, res, url.pathname.slice(Routes.approvals.length + 1));
    return;
  }

  // resource-scheduler R25: the control credential's cancel of any channel's job.
  const cancelled = JOB_CANCEL.exec(url.pathname);
  if (req.method === 'POST' && cancelled?.[1] !== undefined) {
    const answer = await props.jobs.controlCancel(cancelled[1]);
    sendJson(res, answer.status, answer.body);
    return;
  }

  if (url.pathname.startsWith(`${Routes.channelFiles}/`) && (await fileRoute(props, req, res, url.pathname))) return;

  // Every route below whose key is an exact "<method> <path>" match is mutually exclusive by construction (each
  // Routes value names a distinct path), so one lookup replaces what was a chain of ~20 sibling `if`s — itself
  // already over sonarjs/cognitive-complexity's bound before any nesting inside them. Each handler's body is
  // unchanged from the block it was extracted from.
  const handler = V1_ROUTES[key];
  if (handler !== undefined) {
    await handler(props, req, res, url);
    return;
  }

  if (api === 'agent' && (await routeAgent(props, req, res, url, key))) return;

  sendJson(res, 404, { error: `no route for ${key}` });
}

/** Logs a refusal from guard() and answers why, matching REFUSED. Extracted from route() to keep it within bound. */
function refuse(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  api: ApiFamily,
  refused: RefusalReason,
): void {
  props.refusals.record({
    reason: refused,
    api,
    // A server's request always has its method (Node sets it from the request line, as its url).
    method: present(req.method, 'the request method'),
    // Never the credential, even if a caller put it in the path (redacted before the cut, so no part of it
    // survives), and bounded.
    path: url.pathname.replaceAll(props.credential, '<credential>').slice(0, 200),
  });
  const [status, error] = REFUSED[refused];
  // A portal path's refusal carries the portal's headers too: every response of a portal path does (R13).
  const headers = api === 'other' ? portalHeaders('application/json') : { 'content-type': 'application/json' };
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

/** A path no API family names: an application's page and its files (docs/plans/applications.md R56), else the portal's. */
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

/** `GET /v1/apps` (R58). */
async function handleApps(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): Promise<void> {
  sendJson(res, 200, await props.appRuns.list());
}

/** `GET /v1/apps/run?app=` (R59): 404 `unknown_app`, or 409 with the state of one not ready. */
async function handleAppRun(
  props: DaemonServerProps,
  _req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  const answer = await props.appRuns.run(url.searchParams.get('app') ?? '');
  if ('refused' in answer) sendJson(res, answer.refused.status, answer.refused.body);
  else sendJson(res, 200, answer);
}

/** `POST /v1/apps/run` (R60): the closed body `{app}`, then the run's stream. */
async function handleAppRunStart(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = closedBody(await readJson(req), ['app']);
  const app = await props.appRuns.check(nonEmptyString(body, 'app'));
  if ('status' in app) {
    sendJson(res, app.status, app.body);
    return;
  }
  const stream = controlStream<AppRunEvent>(
    props,
    res,
    { route: Routes.appsRun, channel: appChannel(app.application.slug) },
    () => undefined,
  );
  // The launch goes on if the reader hangs up, as `POST /v1/agents`'s does; its writes then go nowhere.
  await props.appRuns.start(app, stream.write);
  stream.end();
}

/** A control-API route handler, as route()'s dispatch table calls it: `req` and `url` are there for the ones that need them. */
type V1Handler = (
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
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
): Promise<void> {
  const body = closedBody(await readJson(req), ['channel', 'source']);
  const name = nonEmptyString(body, 'channel');
  if (!NAME_PATTERN.test(name)) throw new BadRequest(`channel must be a channel name (${NAME_PATTERN.toString()})`);
  const source = body['source'];
  if (source !== 'portal' && source !== 'cli') throw new BadRequest('source must be portal or cli');
  // R1: a channel with no agent, online or launching, and no team's persistence to finalise, has nothing to stop.
  if (!props.supervisor.hasAgentsOn(name)) {
    sendJson(res, 404, { error: `no agent is on channel "${name}"`, reason: 'unknown_channel' });
    return;
  }
  await channelStop(props, res, name, source);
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

/** `GET /v1/health`. */
function handleHealth(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse): void {
  const spend = props.supervisor.spend();
  const body: HealthResponse = {
    ok: true,
    pid: props.pid,
    version: props.version,
    build: props.build,
    startedAt: props.startedAt,
    agents: props.supervisor.list(),
    ...(spend.length === 0 ? {} : { spend }),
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

/**
 * `POST /v1/licences` (docs/plans/licence-agreement.md R4): the user's yes to a launch's refusal, its lists and digest
 * sent back. Under `/v1/`, so the control credential alone reaches it (never an agent's run token). 200 with the
 * agreement as it now stands; 409 with the lists to ask again, or R1's line for a file that does not parse; 400 for a
 * body that is not `{how, agreement}`.
 */
async function handleLicences(props: DaemonServerProps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  let request: LicencesRequest;
  try {
    request = parseLicencesRequest(await readJson(req));
  } catch (error) {
    if (error instanceof LicencesRequestInvalid) throw new BadRequest(error.message);
    throw error;
  }
  const outcome = await props.supervisor.licences.agree(request, props.version);
  if (outcome.ok) sendJson(res, 200, outcome.file);
  else sendJson(res, 409, outcome.conflict);
}

/** `POST /v1/conversations` (patterns-phase-3 R15, R21, R25; agent-files R3a). */
async function handleConversationsRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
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
  ]);
  // patterns-phase-3 R25: an answer to the ask a conversation waits on is channel, user, message and conversation only.
  const answers = optionalString(body, 'conversation');
  if (answers !== undefined) {
    const extra = Object.keys(body).filter((k) => !['channel', 'user', 'message', 'conversation'].includes(k));
    const extraDetail = extra.length > 0 ? `: not ${extra.join(', ')}` : '';
    if (extra.length > 0 || body['user'] === undefined)
      throw new BadRequest(
        `an answer (conversation) carries channel, user and message, and no other key${extraDetail}`,
      );
  }
  // The whole body is validated before the user is claimed: a claim is released only when the conversation's
  // stream closes, so a body refused after it left its user counted online (debt D46; agent-files R3a).
  const channel = props.channels.get(nonEmptyString(body, 'channel'));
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
  // An upload's id: known, unexpired, this channel's and unused, or 400 with nothing posted (R3a). Claimed here.
  const attached = claimConversationUpload(props, channel, body);
  const user = claimConversationUser(props, channel, body, attached);
  await conversation(props, res, channel, { user, recipe, to, text, attached, budget, topic, answers, rungs });
}

/** `POST /v1/conversations`'s upload claim (agent-files R3a). Extracted to keep handleConversationsRoute's complexity in bound. */
function claimConversationUpload(
  props: DaemonServerProps,
  channel: Channel,
  body: { readonly [key: string]: unknown },
): { readonly upload: string; readonly files: readonly Attachment[] } | undefined {
  const upload = optionalString(body, 'attachments');
  if (upload === undefined) return undefined;
  const claimed = props.files.claim(channel.name, upload);
  if (!claimed.ok) throw new BadRequest(claimed.detail);
  return { upload, files: claimed.attachments };
}

/**
 * `POST /v1/conversations`'s user claim, rolling back `attached`'s upload if it is refused (R3a). Extracted as
 * claimConversationUpload is.
 */
function claimConversationUser(
  props: DaemonServerProps,
  channel: Channel,
  body: { readonly [key: string]: unknown },
  attached: { readonly upload: string; readonly files: readonly Attachment[] } | undefined,
): { readonly id: string; release(): void } {
  try {
    return channel.claimUser(optionalString(body, 'user'));
  } catch (error) {
    // A conversation refused after its upload was claimed rolls the upload back (R3a).
    if (attached !== undefined) props.files.refused(channel.name, attached.upload);
    throw error;
  }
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

/** `POST /v1/channel/space` (agent-files R3a). */
async function handleChannelSpaceRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = closedBody(await readJson(req), ['channel', 'recipe', 'rungs']);
  const recipe = optionalString(body, 'recipe');
  const rungs = launchRungs(body, recipe !== undefined);
  await channelSpace(props, res, props.channels.get(nonEmptyString(body, 'channel')), recipe, rungs);
}

/** `POST /v1/channel/files`: a message's attachments, one upload (agent-files R3a). */
async function handleChannelFilesUpload(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
): Promise<void> {
  // A raw body, read as a stream and never passed to readJson (R3a): the manifest's line, then the files' bytes.
  const channel = url.searchParams.get('channel') ?? '';
  const user = url.searchParams.get('user') ?? '';
  if (!NAME_PATTERN.test(channel)) throw new BadRequest(`channel must be a channel name (${NAME_PATTERN.toString()})`);
  const problem = userIdProblem(user, { isDefault: false });
  if (problem !== undefined) throw new BadRequest(`user: ${problem}`);
  if ((req.headers['content-type'] ?? '') !== 'application/octet-stream')
    throw new BadRequest('an upload is sent as application/octet-stream');
  const result = await props.files.upload({ channel, user, body: req });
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
  const body: StateListResponse = await props.supervisor.state.list();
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

/** `GET /v1/channel?name=`: everything on one channel, streamed. */
function handleChannelWatch(props: DaemonServerProps, _req: IncomingMessage, res: ServerResponse, url: URL): void {
  watchChannel(props, res, props.channels.get(url.searchParams.get('name') ?? ''));
}

/** Every control-API route whose key is an exact match, as route() describes. */
const V1_ROUTES: Readonly<Record<string, V1Handler>> = {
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
};

/** An agent-API route handler, as routeAgent()'s dispatch table calls it: `req` and `url` are there for the ones that need them. */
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
    // `returned_full` (docs/plans/film-crew.md R32a): no file of the reply is at fault — the channel's allowance is.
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
 * `POST /agent/v1/channel/allowance` (docs/plans/film-crew.md R32): a production sizes its allowance. The body is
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
 * `POST /agent/v1/channel/resume` (docs/plans/film-crew.md R29a): a team's entry member says whether a relaunch resumes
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
 * `POST /agent/v1/chat/completions` (docs/plans/openai-compatible-endpoint.md R1–R19): an OpenAI chat completion,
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

/** Every agent-API route whose key is an exact match, as routeAgent() describes. */
const AGENT_ROUTES: Readonly<Record<string, AgentHandler>> = {
  [`GET ${Routes.agentChannel}`]: handleAgentChannel,
  [`POST ${Routes.agentMessages}`]: handleAgentMessages,
  [`POST ${Routes.agentAck}`]: handleAgentAck,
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
 * `POST` and `DELETE /agent/v1/run-models` (docs/plans/model-training-team.md R33): the body read (400 for one that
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
 * `POST /agent/v1/datasets/stage` and `/search` (docs/plans/model-training-team.md R20): the body read (400 for one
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
 * The agent's jobs routes (docs/plans/archive/resource-scheduler.md R24, R25, R29, R30): GET a job, POST its cancel, collect or discard,
 * each for the caller the token names; false for any other path or method, route()'s 404.
 */
async function agentJobRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  token: string,
): Promise<boolean> {
  const matched = AGENT_JOB.exec(url.pathname);
  const id = matched?.[1];
  if (id === undefined) return false;
  const action = matched?.[2];
  let answer: JobAnswer;
  if (action === undefined && req.method === 'GET')
    answer = await props.jobs.status(props.supervisor.jobCaller(token), id, url.searchParams.get('waitMs'));
  else if (action === 'cancel' && req.method === 'POST')
    answer = await props.jobs.cancel(props.supervisor.jobCaller(token), id);
  else if (action === 'discard' && req.method === 'POST')
    answer = await props.jobs.discard(props.supervisor.jobCaller(token), id);
  else if (action === 'collect' && req.method === 'POST')
    answer = await props.jobs.collect(props.supervisor.jobCaller(token), id);
  else return false;
  sendJson(res, answer.status, answer.body);
  return true;
}

/**
 * Every `/agent/` route (route()'s `if (api === 'agent')` block, extracted to keep its cognitive complexity within
 * bound, and because the dispatch table above needs a fixed handler shape the whole block didn't have): the guard
 * already admitted the token, live. True if `key` matched one of AGENT_ROUTES (handled); false falls through to
 * route()'s 404, exactly as the unmatched end of the original `if` block did.
 */
async function routeAgent(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  key: string,
): Promise<boolean> {
  const token = present(bearer(req), 'agent token');
  if (key === `POST ${Routes.agentJobs}`) {
    await agentJobStart(props, req, res, token);
    return true;
  }
  if (url.pathname.startsWith(`${Routes.agentJobs}/`)) return agentJobRoute(props, req, res, url, token);
  const handler = AGENT_ROUTES[key];
  if (handler === undefined) return false;
  await handler(props, req, res, token, url);
  return true;
}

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
 * among them, never waits on it. `onEnd` runs once, when the stream ends for any reason.
 *
 * A route ends its stream only once it has written how it ended, never in a `finally`: a throw past its own catch
 * must find the stream open, so createDaemonServer's catch cuts it (`res.destroy`) and no reader takes the stream for
 * a whole one. Ended first, the cut did nothing, and a reader saw a clean end with no ending event (the cleanup
 * review's R1-COV-005 tests found it in channelStop on 2026-10-23).
 */
function controlStream<E extends { readonly type: string }>(
  props: DaemonServerProps,
  res: ServerResponse,
  route: { readonly route: string; readonly channel: string },
  onEnd: () => void,
): ControlStream<E | StreamError> {
  res.writeHead(200, { 'content-type': SSE_CONTENT_TYPE, 'cache-control': 'no-store' });
  let ended = false;
  const finish = (): void => {
    if (ended) return;
    ended = true;
    clearInterval(heartbeat);
    onEnd();
  };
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
    res.end(sseEvent(slow));
    finish();
  };
  const heartbeat = setInterval(() => {
    send(SSE_HEARTBEAT);
  }, props.heartbeatMs);
  res.once('close', finish);
  return {
    write: (event) => {
      send(sseEvent(event));
    },
    end: () => {
      if (!res.writableEnded) res.end();
      finish();
    },
    ended: () => ended || res.destroyed,
  };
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
): Promise<void> {
  const stream = controlStream<ChannelStopEvent>(
    props,
    res,
    { route: Routes.channelStop, channel: name },
    () => undefined,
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
  /** A claimed upload (agent-files R3a): used once the message is posted, rolled back when it is not. */
  attached: { readonly upload: string; readonly files: readonly Attachment[] } | undefined;
  /** Its conversation's budget (patterns-phase-3 R15), checked. */
  budget: ConversationBudgetRequest | undefined;
  /** The topic it is for (R21), never with `to`. */
  topic: string | undefined;
  /** The conversation it answers (R25): alone, with no recipe, to, attachments, budget or topic. */
  answers: string | undefined;
  /** The rungs its recipe's launch takes (model-ladder R9); `{}` for none. */
  rungs: LaunchRungs;
};

/**
 * A body's `rungs` (docs/plans/model-ladder.md R9), checked: `{}` when absent; 400 when malformed, or when the body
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
  // However the conversation is refused — its recipe, the hang-up before the post, the post itself — an upload it
  // named is rolled back (R3a). Said once, at the first refusal.
  const refuseUpload = (): void => {
    if (request.attached !== undefined && !posted) {
      posted = true;
      props.files.refused(channel.name, request.attached.upload);
    }
  };
  const stream = controlStream<ConversationEvent>(
    props,
    res,
    { route: Routes.conversations, channel: channel.name },
    () => {
      unwatch.fn?.();
      request.user.release();
    },
  );
  const write = stream.write;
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

  // Post and subscribe in the same tick. A delivery to an agent that does not persist is made in post(); one to a
  // persisted agent waits for its entry's write (agent-persistence R9 (a)) and comes later. Every later event —
  // a deferred delivery's, a post, an ack, a leave — arrives after this tick, so nothing is missed between the two.
  const message = postConversationMessage(props, channel, request, stream, write, fail, refuseUpload);
  if (message === undefined) return;
  if (request.attached !== undefined) {
    posted = true;
    // Kept, and each file logged files.attached with the agents it reaches (R8, R14).
    props.files.used(channel.name, request.attached.upload, { user: request.user.id, agents: channel.handles() });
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
  // the stream.ended() check above returned there, and nothing since has awaited, while Node emits a response's
  // 'close' only from a later tick.
  res.once('close', () => {
    props.logger.info('conversation.closed', { channel: channel.name, conversation: message.conversation });
  });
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
  request: ConversationRequest,
  stream: ControlStream<ConversationEvent | StreamError>,
  write: (event: ConversationEvent | StreamError) => void,
  fail: (event: string, error: unknown) => void,
  refuseUpload: () => void,
): ConversationMessage | undefined {
  try {
    return request.answers !== undefined
      ? channel.answer({ from: request.user.id, conversation: request.answers, text: request.text })
      : channel.postToConversation({
          from: request.user.id,
          kind: 'input',
          text: request.text,
          ...(request.to === undefined ? {} : { to: request.to }),
          ...(request.attached === undefined ? {} : { attachments: request.attached.files }),
          ...(request.budget === undefined ? {} : { budget: request.budget }),
          ...(request.topic === undefined ? {} : { topic: request.topic }),
        });
  } catch (error) {
    if (handleConversationRefusal(props, channel, request, stream, write, refuseUpload, error)) return undefined;
    fail('conversation.post_failed', error);
    return undefined;
  }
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
 * and its `launched`, then `team_launched`, or one `error` (a licence refusal, logged at info by its check; any other
 * failure logged here as `launch.failed`). Resolves true after `team_launched`. `resent` takes each re-sent
 * conversation (agent-persistence R9 (i)). Also the launch `POST /v1/apps/run` performs (docs/plans/applications.md R60).
 */
export async function streamTeamLaunch(
  props: Pick<DaemonServerProps, 'supervisor' | 'logger'>,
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
): Promise<void> {
  const stream = controlStream<SpaceEvent>(
    props,
    res,
    { route: Routes.channelSpace, channel: channel.name },
    () => undefined,
  );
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
 * A returned file's own routes, by method: `HEAD` whether it is held, `GET` its bytes, `DELETE` it. The id is never
 * decoded: an id is 32 hex, and a malformed escape is a 404, not a 500 (CR-L4). False for any other method.
 */
async function fileRoute(
  props: DaemonServerProps,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
): Promise<boolean> {
  const id = path.slice(Routes.channelFiles.length + 1);
  if (req.method === 'HEAD') await held(props, res, id);
  else if (req.method === 'GET') await download(props, res, id);
  else if (req.method === 'DELETE') await deleteFile(props, res, id);
  else return false;
  return true;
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
 * `DELETE /v1/channel/files/<id>` (docs/plans/files-delete-rename.md R14, R17, R18, R20): the returned file `id`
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
  if (!reset.ok) {
    sendJson(res, 409, { error: reset.detail, reason: reset.reason });
    return;
  }
  const answer: StateResetResponse = { removed: reset.removed };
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
  if (!prepared.ok) {
    sendJson(res, 409, { error: prepared.detail, reason: prepared.reason });
    return;
  }
  const stream = controlStream<StateEraseEvent>(props, res, { route: Routes.stateReset, channel }, () => undefined);
  try {
    await prepared.run((event) => {
      stream.write(event);
    });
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
  unwatch.fn = channel.watch(message.conversation, stream.write);
  stream.write({ type: 'posted', message, working: channel.working(message.conversation) });
}

/** Everything on one channel, the models' output included, streamed to a watcher until it hangs up or falls behind. */
function watchChannel(props: DaemonServerProps, res: ServerResponse, channel: Channel): void {
  // A property, not a `let` (prefer-const): see conversation()'s unwatch for why.
  const unwatch: { fn: (() => void) | undefined } = { fn: undefined };
  const stream = controlStream<WatchEvent>(props, res, { route: Routes.channel, channel: channel.name }, () =>
    unwatch.fn?.(),
  );
  unwatch.fn = channel.watchAll(stream.write);
  stream.write({ type: 'watching', channel: channel.name, agents: channel.handles() });
  // The tool calls running now, in this same turn so no event of theirs comes between (the web plan live-reconnect.md R7).
  for (const event of channel.openTools()) stream.write(event);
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
    // Each raise of its channel space's bounds (docs/plans/film-crew.md R32).
    (bounds) => {
      write({ type: 'bounds', ...bounds });
    },
  );
  res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' });
  write({
    type: 'welcome',
    handle: agent.handle,
    channel: agent.channel,
    // The daemon's run id (docs/plans/film-crew.md R4a).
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
    // Its consults name one member each (docs/plans/nonneural-3d-modeler.md R15a), only when its recipe says so.
    ...(agent.singleConsult === true ? { singleConsult: true } : {}),
    // Its reply's named fields (docs/plans/image-generation.md R34), only when its recipe has them.
    ...(agent.answerSchema === undefined ? {} : { answerSchema: agent.answerSchema }),
    // Its call turns offer no pass and their frame says a consult to it is always its answer (agent-calls R4 as
    // amended 2026-10-31), only when its recipe says so. Missed here when the amendment landed — the welcome the
    // image reads is this record, and without the flag its call turns offered pass, which the modeler's model
    // then took (the modeler-3d suite's first recorded run, 2026-11-01).
    ...(agent.noPass === true ? { noPass: true } : {}),
    // The most tokens one of its model calls may ask for (docs/plans/nonneural-3d-modeler.md R26(e)), only when its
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
    // A coding team member's session bounds (docs/plans/coding-team.md R34), for its sessions. Missed here when R34's
    // welcome field landed: every member session then failed at its first consult (A29's first studio run, 2026-11-27).
    ...(agent.memberTask === undefined ? {} : { memberTask: agent.memberTask }),
    ...teamWelcome(agent),
    // Its channel file space's bounds as it joins (docs/plans/film-crew.md R32): the defaults until a `size` call.
    bounds: props.supervisor.boundsFor(token),
  });
  const heartbeat = setInterval(() => {
    write({ type: 'heartbeat' });
  }, props.heartbeatMs);
  res.socket?.setKeepAlive(true);
  res.once('close', () => {
    clearInterval(heartbeat);
    props.supervisor.disconnect(token);
  });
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

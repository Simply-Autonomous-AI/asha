// The coding image's task loop wired to the harness and the container (docs/plans/archive/coding-agent.md R8, R12, R14, R20):
// the two repository routes and the model list as a FolderTaskHarness, each route waited on for its bound and
// ROUTE_MARGIN_MS; a task's programs spawned by Node as the task's uid with standard input closed; and the task's
// bounds read from what the welcome gave the agent's context.

import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import { boundedSignal } from '../shared/abort.js';
import { LOOP_SILENCE_MARGIN_MS, Routes, TRACEPARENT_HEADER } from '../shared/protocol.js';
import {
  COPY_IN_BOUND_MS,
  COPY_OUT_BOUND_MS,
  ROUTE_MARGIN_MS,
  type CopyInAnswer,
  type CopyOutAnswer,
  type CopyOutRequest,
  type RepoRefusal,
  type TeamCopyOutRequest,
} from '../shared/repo.js';
import type { InstallAnswer, InstallRequest, InstallStage } from '../shared/workspace.js';
import {
  processesOf,
  TASK_UID,
  type FolderTaskBounds,
  type FolderTaskDeps,
  type FolderTaskHarness,
} from './folder-task.js';
import { HarnessRequestError, type AgentContext, type AgentEnvironment } from './index.js';

/** The status every answer of the three routes is given with, a refusal's too (R12). */
const OK = 200;

export interface FolderHarnessProps {
  readonly environment: AgentEnvironment;
  /** The SDK's harness fetch (createHarnessFetch): node:http, with no header cut of its own. */
  readonly fetch: typeof fetch;
  /** The model list's bound. */
  readonly requestTimeoutMs: number;
  /** A signal aborted after `ms`: boundedSignal (AbortSignal.timeout, rounded up) unless a test names its own. */
  readonly timeout?: (ms: number) => AbortSignal;
}

/** Whether `value` is a plain object. */
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A team's answer's record folder (docs/plans/archive/coding-team.md R21), kept when the answer carries one. */
function recordOf(body: Record<string, unknown>): { readonly record?: string } {
  return typeof body['record'] === 'string' ? { record: body['record'] } : {};
}

/** A route's answer read as a RepoRefusal, or undefined when it is not one; a team's keeps its record's folder. */
function refusalOf(body: Record<string, unknown>): RepoRefusal | undefined {
  const { ok, reason, detail } = body;
  return ok === false && typeof reason === 'string' && typeof detail === 'string'
    ? { ok: false, reason, detail, ...recordOf(body) }
    : undefined;
}

/** The answer a route gave, at 200, as JSON; any other status, or JSON of another shape, throws HarnessRequestError. */
async function answerOf(route: string, response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (response.status !== OK) throw new HarnessRequestError(route, response.status, text);
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new HarnessRequestError(route, response.status, text, { cause: error });
  }
  if (!isObject(body)) throw new HarnessRequestError(route, response.status, text);
  return body;
}

/** The two repository routes and the model list, as the task loop asks for them (the build notes' steps 2, 3 and 8). */
export function folderTaskHarness(props: FolderHarnessProps): FolderTaskHarness {
  const url = (route: string): URL => new URL(route, props.environment.harnessUrl);
  const authorization = `Bearer ${props.environment.agentToken}`;
  const timeout = props.timeout ?? ((ms: number) => boundedSignal(ms));
  const post = (
    route: string,
    traceparent: string,
    boundMs: number,
    body?: CopyOutRequest | TeamCopyOutRequest,
  ): Promise<Response> =>
    props.fetch(url(route), {
      method: 'POST',
      headers: {
        authorization,
        [TRACEPARENT_HEADER]: traceparent,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: timeout(boundMs + ROUTE_MARGIN_MS),
    });
  return {
    async copyIn(traceparent: string): Promise<CopyInAnswer | RepoRefusal> {
      const route = Routes.agentRepoCopyIn;
      const body = await answerOf(route, await post(route, traceparent, COPY_IN_BOUND_MS));
      const { ok, base, branch } = body;
      if (ok === true && typeof base === 'string' && typeof branch === 'string') return { ok, base, branch };
      const refusal = refusalOf(body);
      if (refusal === undefined) throw new HarnessRequestError(route, OK, JSON.stringify(body));
      return refusal;
    },
    async copyOut(
      request: CopyOutRequest | TeamCopyOutRequest,
      traceparent: string,
    ): Promise<CopyOutAnswer | RepoRefusal> {
      const route = Routes.agentRepoCopyOut;
      const body = await answerOf(route, await post(route, traceparent, COPY_OUT_BOUND_MS, request));
      const { ok, outcome } = body;
      if (ok === true && isObject(outcome) && typeof outcome['kind'] === 'string')
        return { ok, outcome: outcome as unknown as CopyOutAnswer['outcome'], ...recordOf(body) };
      const refusal = refusalOf(body);
      if (refusal === undefined) throw new HarnessRequestError(route, OK, JSON.stringify(body));
      return refusal;
    },
    async modelId(): Promise<string> {
      const route = Routes.agentModels;
      const response = await props.fetch(url(route), {
        headers: { authorization },
        signal: timeout(props.requestTimeoutMs),
      });
      const { data } = await answerOf(route, response);
      const first: unknown = Array.isArray(data) ? data[0] : undefined;
      if (!isObject(first) || typeof first['id'] !== 'string')
        throw new HarnessRequestError(route, OK, JSON.stringify({ data }));
      return first['id'];
    },
  };
}

/** One install stage's answer read as the wire gives it (coding-team R36), or undefined when it is of another shape. */
function stageOf(value: unknown): InstallStage | undefined {
  if (!isObject(value)) return undefined;
  const { exit, ms, output, boundHit } = value;
  return (exit === null || typeof exit === 'number') &&
    typeof ms === 'number' &&
    typeof output === 'string' &&
    typeof boundHit === 'boolean'
    ? { exit, ms, output, boundHit }
    : undefined;
}

/**
 * A workspace team's director's install (docs/plans/archive/coding-team.md R36): the request posted as JSON with the token,
 * waited on for its own bound and ROUTE_MARGIN_MS; both stages' answer, or the route's refusal as data; any other
 * answer a HarnessRequestError.
 */
export function workspaceInstall(
  props: FolderHarnessProps,
): (request: InstallRequest) => Promise<InstallAnswer | RepoRefusal> {
  const timeout = props.timeout ?? ((ms: number) => boundedSignal(ms));
  return async (request) => {
    const route = Routes.agentWorkspaceInstall;
    const response = await props.fetch(new URL(route, props.environment.harnessUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${props.environment.agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manager: request.manager, inputs: request.inputs, timeoutMs: request.timeoutMs }),
      signal: timeout(request.timeoutMs + ROUTE_MARGIN_MS),
    });
    const body = await answerOf(route, response);
    const fetch = stageOf(body['fetch']);
    const build = body['build'] === null ? null : stageOf(body['build']);
    if (body['ok'] === true && fetch !== undefined && build !== undefined) return { ok: true, fetch, build };
    const refusal = refusalOf(body);
    if (refusal === undefined) throw new HarnessRequestError(route, OK, JSON.stringify(body));
    return refusal;
  };
}

/** A task's program spawned by Node: as `options.uid`, in `options.cwd`, with exactly `options.env`, stdin closed. */
export const nodeTaskSpawn: FolderTaskDeps['spawn'] = (command, args, options) => {
  const child = spawn(command, args, {
    uid: options.uid,
    gid: options.gid,
    cwd: options.cwd,
    env: options.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<{ readonly code: number | null; readonly signal: string | null }>((resolve, reject) => {
    child.once('error', reject);
    // 'exit', not 'close': a process the program left may hold its output open (folder-task's bounded read).
    child.once('exit', (code, signal) => {
      resolve({ code, signal });
    });
  });
  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill: () => {
      child.kill('SIGKILL');
    },
  };
};

/**
 * The task's bounds from the agent's context (R4, R6, R8, R14): its recipe's `folderTask`, its model's two silence
 * bounds, each plus LOOP_SILENCE_MARGIN_MS, and its model's `contextSize`, which a loop folder image's launch gives;
 * one absent is a defect of the launch, and throws.
 */
export function folderTaskBounds(
  context: Pick<AgentContext, 'folderTask' | 'firstChunkBoundMs' | 'idleBoundMs' | 'contextSize' | 'maxTokens'>,
): FolderTaskBounds {
  const { folderTask, firstChunkBoundMs, idleBoundMs, contextSize, maxTokens } = context;
  if (
    folderTask === undefined ||
    firstChunkBoundMs === undefined ||
    idleBoundMs === undefined ||
    contextSize === undefined
  )
    throw new Error(
      `a folder task needs the welcome's folderTask, firstChunkBoundMs, idleBoundMs and contextSize; it gave ${JSON.stringify({ folderTask, firstChunkBoundMs, idleBoundMs, contextSize })}`,
    );
  return {
    callLimit: folderTask.callLimit,
    opencodeBoundMs: folderTask.opencodeBoundMs,
    // R6, R8: opencode's two silence timeouts and the shim's own, each the gateway's bound and the margin.
    headerTimeoutMs: firstChunkBoundMs + LOOP_SILENCE_MARGIN_MS,
    chunkTimeoutMs: idleBoundMs + LOOP_SILENCE_MARGIN_MS,
    contextSize,
    maxTokens,
  };
}

/** The task loop's dependencies on Node and the container (the build notes' step by step): all but its three parts. */
export function nodeFolderTaskDeps(parts: Pick<FolderTaskDeps, 'harness' | 'shim' | 'log'>): FolderTaskDeps {
  return {
    ...parts,
    spawn: nodeTaskSpawn,
    processesLeft: () => processesOf(TASK_UID),
    sleep: (ms) => delay(ms),
    now: () => Date.now(),
    timer: (ms, fire) => {
      const timer = setTimeout(fire, ms);
      return () => {
        clearTimeout(timer);
      };
    },
  };
}

// `context.jobs` (docs/plans/archive/resource-scheduler.md R32): a scripted image's client of the jobs routes — start, status,
// wait, cancel, collect and discard — each request bounded as R32 bounds it. A 200 is the route's answer, a refusal
// among them; a 400, a 403 and a 503 are refusals too, `bad_request`, the 403's own reason (`module_forbidden`, the
// start's ungranted command) and the 503's (`stopping`, `space_busy`); any other status, or a body that is not JSON,
// is a harness defect and throws JobsRequestError. No tool is offered to a model for them.

import { withTimeout } from '../shared/abort.js';
import { Routes } from '../shared/protocol.js';

/** `start`'s bound (R32): R16's 100,000 ms answer and a margin. */
export const JOB_START_TIMEOUT_MS = 115_000;
/** `collect`'s bound (R32): R29's 600,000 ms copy and a margin. */
export const JOB_COLLECT_TIMEOUT_MS = 615_000;
/** What `wait` adds to its `waitMs` (R32): at most 240,000 + 15,000, under Node fetch's 300,000 ms header bound. */
export const JOB_WAIT_MARGIN_MS = 15_000;
/** R24's longest wait. */
const MAX_JOB_WAIT_MS = 240_000;

/** A job's twelve public fields (R24). */
export interface JobView {
  readonly id: string;
  readonly module: string;
  readonly command: string;
  readonly state:
    'starting' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'stopped_low_memory' | 'cancelled' | 'interrupted';
  readonly attempt: number;
  /** The job's last `progress` line (R21): step `step` of `of`, at `at` (ISO 8601). */
  readonly progress: { readonly step: number; readonly of: number; readonly at: string } | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly failure: {
    readonly exitCode: number | null;
    readonly signal: string | null;
    readonly stderrTail: string;
    readonly reason: string;
  } | null;
  readonly outputs: readonly { readonly path: string; readonly size: number; readonly sha256: string }[] | null;
  readonly discarded: boolean;
}

/** A jobs route's refusal: its own reason, or `bad_request` for a 400, or a 503's reason. */
interface JobRefused {
  readonly ok: false;
  readonly reason: string;
  readonly detail: string;
}

interface JobStartRequest {
  readonly module: string;
  readonly command: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** R27: the job whose new attempt this is. */
  readonly resume?: string;
}

export interface AgentJobs {
  readonly start: (request: JobStartRequest) => Promise<{ readonly ok: true; readonly job: string } | JobRefused>;
  readonly status: (id: string) => Promise<JobView | JobRefused>;
  /** Answers when the job ends or `waitMs` (1..240,000) passes; a member's messageTimeoutMs must be above it. */
  readonly wait: (id: string, waitMs: number) => Promise<JobView | JobRefused>;
  readonly cancel: (id: string) => Promise<JobView | JobRefused>;
  readonly collect: (id: string) => Promise<{ readonly ok: true; readonly paths: readonly string[] } | JobRefused>;
  readonly discard: (id: string) => Promise<{ readonly ok: true } | JobRefused>;
}

export interface JobsClientProps {
  readonly environment: { readonly harnessUrl: string; readonly agentToken: string };
  readonly fetch: typeof fetch;
  /** The bound on status, cancel and discard: the SDK's `requestTimeoutMs`. */
  readonly requestTimeoutMs: number;
}

/** A jobs route answered a status it does not answer (200, 400, 403, 503), or a body that is not JSON: a harness defect. */
export class JobsRequestError extends Error {
  readonly route: string;
  readonly status: number;
  readonly body: string;
  constructor(route: string, status: number, body: string) {
    super(`harness rejected ${route}: HTTP ${String(status)}: ${body}`);
    this.name = 'JobsRequestError';
    this.route = route;
    this.status = status;
    this.body = body;
  }
}

const OK = 200;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const UNAVAILABLE = 503;

/** The client R32 describes, over `props`. */
export function jobsClient(props: JobsClientProps): AgentJobs {
  const request = async <T>(
    path: string,
    timeoutMs: number,
    init: { readonly method: 'GET' } | { readonly method: 'POST'; readonly body: unknown },
  ): Promise<T | JobRefused> => {
    const url = new URL(path, props.environment.harnessUrl);
    const response = await props.fetch(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${props.environment.agentToken}`,
        ...(init.method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(init.method === 'POST' ? { body: JSON.stringify(init.body) } : {}),
      signal: withTimeout(timeoutMs),
    });
    const text = await response.text();
    const json = (): unknown => {
      try {
        return JSON.parse(text);
      } catch {
        // Not JSON: the route answers none, so it is the defect below, named by its route and status.
        throw new JobsRequestError(url.pathname, response.status, text);
      }
    };
    if (response.status === OK) return json() as T | JobRefused;
    if (response.status === BAD_REQUEST || response.status === FORBIDDEN || response.status === UNAVAILABLE) {
      const body = json() as { readonly error?: unknown; readonly reason?: unknown };
      const reason = response.status === BAD_REQUEST ? 'bad_request' : body.reason;
      if (typeof reason === 'string' && typeof body.error === 'string')
        return { ok: false, reason, detail: body.error };
    }
    throw new JobsRequestError(url.pathname, response.status, text);
  };
  const job = (id: string, action?: string): string => {
    const path = `${Routes.agentJobs}/${encodeURIComponent(id)}`;
    return action === undefined ? path : `${path}/${action}`;
  };
  const post = { method: 'POST', body: {} } as const;
  return {
    start: async (body) => {
      const answer = await request<{ readonly ok: true; readonly job: string; readonly state: 'starting' }>(
        Routes.agentJobs,
        JOB_START_TIMEOUT_MS,
        { method: 'POST', body },
      );
      return answer.ok ? { ok: true, job: answer.job } : answer;
    },
    status: (id) => request<JobView>(job(id), props.requestTimeoutMs, { method: 'GET' }),
    wait: (id, waitMs) => {
      if (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > MAX_JOB_WAIT_MS)
        return Promise.reject(new RangeError(`wait: waitMs ${String(waitMs)} is not a whole number of 1..240000`));
      return request<JobView>(`${job(id)}?waitMs=${String(waitMs)}`, waitMs + JOB_WAIT_MARGIN_MS, { method: 'GET' });
    },
    cancel: (id) => request<JobView>(job(id, 'cancel'), props.requestTimeoutMs, post),
    collect: (id) =>
      request<{ readonly ok: true; readonly paths: readonly string[] }>(
        job(id, 'collect'),
        JOB_COLLECT_TIMEOUT_MS,
        post,
      ),
    discard: (id) => request<{ readonly ok: true }>(job(id, 'discard'), props.requestTimeoutMs, post),
  };
}

/** `context.jobs` of a client that serves none (a test's fake): every call rejects, naming why. */
export const NO_JOBS: AgentJobs = (() => {
  const refuse = (): Promise<never> => Promise.reject(new Error('context.jobs: this agent client serves no jobs'));
  return { start: refuse, status: refuse, wait: refuse, cancel: refuse, collect: refuse, discard: refuse };
})();

// A scripted member's client of the daemon's dataset routes (docs/plans/archive/model-training-team.md R20, R28 (4); A18): a
// search of the dataset host and the stage of one repository's current revision into the team's data folder, each
// sent with the run's token and bounded by the route's own bound and a margin, as `context.jobs` bounds its calls
// (src/agent-sdk/jobs.ts). A 200 is the route's answer, a refusal or failure among them (`invalid_arguments`,
// `upstream_error`, `digest_mismatch`, `timeout`); a 400 is the refusal `bad_request`; any other status, or a body that
// is not a JSON object with a boolean `ok`, is a harness defect and throws DatasetsRequestError. No tool is offered to a
// model for them: a member names a dataset and never downloads one (R20).

import { withTimeout } from '../shared/abort.js';
import { Routes } from '../shared/protocol.js';

/** What a bound adds to the route's own: the answer's way back (resource-scheduler R32's margin). */
const DATASETS_MARGIN_MS = 15_000;
/** The daemon's bound on a search's one request (src/daemon/datasets/index.ts SEARCH_TIMEOUT_MS). */
const DAEMON_SEARCH_MS = 30_000;
/** The daemon's bound on a whole stage (STAGE_TIMEOUT_MS there). */
const DAEMON_STAGE_MS = 3_600_000;
/** The search's bound: the daemon's and the margin. */
export const DATASET_SEARCH_TIMEOUT_MS = DAEMON_SEARCH_MS + DATASETS_MARGIN_MS;
/** The stage's bound: the daemon's and the margin. */
export const DATASET_STAGE_TIMEOUT_MS = DAEMON_STAGE_MS + DATASETS_MARGIN_MS;

/** One repository a search answers: its id, its licence tags' identifiers, its size in bytes or null, its downloads. */
interface FoundDataset {
  readonly id: string;
  readonly licences: readonly string[];
  readonly size: number | null;
  readonly downloads: number;
}

/** One file of a staged dataset, as the host's listing gave it. */
interface StagedDatasetFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** A route's refusal or failure: its reason, the field it names when it names one, and its detail. */
interface DatasetRefused {
  readonly ok: false;
  readonly reason: string;
  readonly field?: string;
  readonly detail: string;
}

export interface AgentDatasets {
  /** At most 10 repositories of the dataset host for `query` (R20; the plan's Answered 44). */
  readonly search: (
    query: string,
  ) => Promise<{ readonly ok: true; readonly results: readonly FoundDataset[] } | DatasetRefused>;
  /**
   * `repo`'s current revision staged for `measure` at `run/datasets/<entry>/` of the team's data folder (R20; Answered
   * 29, 30, 36).
   */
  readonly stage: (request: { readonly repo: string; readonly measure: string }) => Promise<
    | {
        readonly ok: true;
        readonly entry: string;
        readonly repo: string;
        readonly revision: string;
        readonly files: readonly StagedDatasetFile[];
      }
    | DatasetRefused
  >;
}

export interface DatasetsClientProps {
  readonly environment: { readonly harnessUrl: string; readonly agentToken: string };
  readonly fetch: typeof fetch;
}

/** A dataset route answered a status it does not answer (200, 400), or a body that is not its answer: a harness defect. */
export class DatasetsRequestError extends Error {
  readonly route: string;
  readonly status: number;
  readonly body: string;
  constructor(route: string, status: number, body: string) {
    super(`harness rejected ${route}: HTTP ${String(status)}: ${body}`);
    this.name = 'DatasetsRequestError';
    this.route = route;
    this.status = status;
    this.body = body;
  }
}

const OK = 200;
const BAD_REQUEST = 400;

const isObject = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The client R20's routes are, over `props`. */
export function datasetsClient(props: DatasetsClientProps): AgentDatasets {
  const post = async <T>(route: string, body: unknown, timeoutMs: number): Promise<T | DatasetRefused> => {
    const url = new URL(route, props.environment.harnessUrl);
    const response = await props.fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${props.environment.agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: withTimeout(timeoutMs),
    });
    const text = await response.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON: neither route answers one, so it is the defect below, named by its route and status.
      throw new DatasetsRequestError(url.pathname, response.status, text);
    }
    if (response.status === OK && isObject(json) && typeof json['ok'] === 'boolean') return json as T | DatasetRefused;
    if (response.status === BAD_REQUEST && isObject(json) && typeof json['error'] === 'string')
      return { ok: false, reason: 'bad_request', detail: json['error'] };
    throw new DatasetsRequestError(url.pathname, response.status, text);
  };
  return {
    search: (query) => post(Routes.agentDatasetsSearch, { query }, DATASET_SEARCH_TIMEOUT_MS),
    stage: (request) =>
      post(Routes.agentDatasetsStage, { repo: request.repo, measure: request.measure }, DATASET_STAGE_TIMEOUT_MS),
  };
}

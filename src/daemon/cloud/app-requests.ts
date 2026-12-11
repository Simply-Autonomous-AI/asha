// An application's two frames on the console's session (docs/plans/applications.md, Version 1, R62, R63): `app_req`,
// from an owner's tab, `{k, rid, op, app}` with `op` `state` or `launch`; and `app_res`, the host's answer,
// `{k, rid, ok: true, contract, capabilities, version, bundle, run}` or `{k, rid, ok: false, reason, detail}`. Both are
// read and checked here with their exact keys, an answer before it is sealed (a frame built wrongly is a defect that
// throws, never a frame sent); the registry's entries are in relay-frames.ts, and the relay that answers is
// channel-relay.ts, through `AppRequests` below.
//
// `state` is answered from `GET /v1/apps` and `GET /v1/apps/run`, within 3 s; `launch` from `POST /v1/apps/run`, within
// 15 minutes (the slowest team start measured is under 5), one launch at a time on the host, and only while the
// machine's switch (`asha --cloud apps on`, apps-settings.ts) is on, read at every request. Each launch is logged with
// the session's caller and its outcome, never with any text of the user's.

import { byCodeUnit } from '../../shared/order.js';
import type { AppRunEvent, AppRunState, AppsResponse } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import type { Role } from './channel-content.js';

/** `app_req`'s largest plaintext, in bytes of its UTF-8 JSON (R62). */
export const APP_REQ_BYTES = 512;
/** `app_res`'s largest plaintext (R62): 3 KB once padded, one AppSync metered message. */
export const APP_RES_BYTES = 3_000;
/** How long a `state` may take, both reads together (R63). */
export const STATE_BOUND_MS = 3_000;
/** How long a `launch` may take (R63): three times the slowest team start measured, under 5 minutes. */
export const LAUNCH_BOUND_MS = 900_000;
/** The longest file name an upload's answer carries (R80). */
const UPLOAD_NAME_MAX = 255;
/** The most characters of an answer's `detail`. */
const DETAIL_MAX = 200;

/**
 * A request's id (R62): 1 to 32 letters and digits. Matches `"r1"` and 32 `"a"`s; rejects `""`, `"r-1"` and 33 `"a"`s.
 * https://regex101.com/?regex=%5E%5BA-Za-z0-9%5D%7B1%2C32%7D%24&testString=r1
 */
const RID = /^[A-Za-z0-9]{1,32}$/;
/**
 * An application's slug (R54's pattern): a lower-case letter, then at most 27 lower-case letters, digits and dashes, so
 * that `app-<slug>` is a channel name of at most 32 characters. Matches `"image-generation"`; rejects `"Bad"`, `"1a"`
 * and `"a_b"`.
 * https://regex101.com/?regex=%5E%5Ba-z%5D%5Ba-z0-9-%5D%7B0%2C27%7D%24&testString=image-generation
 */
const APP_SLUG = /^[a-z][a-z0-9-]{0,27}$/;

/**
 * An upload id the daemon returns (`src/daemon/files`): 32 lower-case hex characters. Matches 32 `"0"`s; rejects 31
 * and `"A"`s.
 * https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B32%7D%24&testString=00000000000000000000000000000000
 */
export const UPLOAD_ID = /^[0-9a-f]{32}$/;

/** The channel the server names for an application (R59, R78). */
export function appChannel(slug: string): string {
  return `app-${slug}`;
}

/** The two operations of an `app_req` (R62). */
type AppOp = 'state' | 'launch';

/** An `app_req`, read and checked: its id, its operation and the application's slug, and nothing else. */
export interface AppRequest {
  readonly rid: string;
  readonly op: AppOp;
  readonly app: string;
}

/**
 * Why an `app_req` or an upload is refused (R62, R80): a closed set, the website's words for each. `not-an-image`,
 * `mismatch`, `fetch-failed` and `gone` are an upload's (app-uploads-s3.ts; the web plan direct-uploads.md R5);
 * `too-large` and `incomplete` were `up_part`'s until it was retired on 2026-12-09, and stay words a website reads.
 */
const APP_REFUSALS = [
  'unknown-app',
  'not-ready',
  'switch-off',
  'licences',
  'partly-up',
  'failed',
  'busy',
  'too-large',
  'not-an-image',
  'incomplete',
  'mismatch',
  'fetch-failed',
  'gone',
] as const;
type AppRefusal = (typeof APP_REFUSALS)[number];

/** The capabilities an answer may state (R62, R82): never `licences.agree` in version 1. */
const STATED = ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'run.launch'] as const;
export type StatedCapability = (typeof STATED)[number];

/** An `app_res`, without `k`. */
export type AppAnswer =
  | {
      readonly rid: string;
      readonly ok: true;
      readonly contract: { readonly major: number; readonly minor: number };
      readonly capabilities: readonly StatedCapability[];
      readonly version: string;
      readonly bundle: string;
      readonly run: AppRunState;
    }
  /** An upload's answer (R80): `rid` the upload's `uid`, `upload` the daemon's id for it, `name` the file's. */
  | { readonly rid: string; readonly ok: true; readonly upload: string; readonly name: string }
  /** A direct upload's `check` passed (the web plan direct-uploads.md R4): the page may begin its upload to S3. */
  | { readonly rid: string; readonly ok: true; readonly go: true }
  | { readonly rid: string; readonly ok: false; readonly reason: AppRefusal; readonly detail: string };

type Fields = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keysAre(value: Fields, keys: readonly string[]): boolean {
  return Object.keys(value).sort(byCodeUnit).join(',') === [...keys].sort(byCodeUnit).join(',');
}

/** An `app_req` of its exact form (R62), `k` included; undefined for any other key, a bad `rid`, `op` or slug. */
export function readAppRequest(value: Fields): AppRequest | undefined {
  const { k, rid, op, app } = value;
  if (k !== 'app_req' || !keysAre(value, ['k', 'rid', 'op', 'app'])) return undefined;
  if (typeof rid !== 'string' || !RID.test(rid)) return undefined;
  if (op !== 'state' && op !== 'launch') return undefined;
  if (typeof app !== 'string' || !APP_SLUG.test(app)) return undefined;
  return { rid, op, app };
}

function textOk(value: unknown, max: number): boolean {
  return typeof value === 'string' && value.length <= max;
}

function stringsOk(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((each) => typeof each === 'string');
}

/** A RunState of contract 1.0's exact form (src/app-kit/contract.ts). */
function runOk(value: unknown): boolean {
  if (!isRecord(value) || !keysAre(value, ['app', 'team', 'channel', 'up', 'roster', 'tools', 'agents'])) return false;
  const { app, team, channel, up, roster, tools, agents } = value;
  return (
    typeof app === 'string' &&
    typeof team === 'string' &&
    typeof channel === 'string' &&
    typeof up === 'boolean' &&
    Array.isArray(roster) &&
    roster.every(
      (each) =>
        isRecord(each) &&
        keysAre(each, ['member', 'entry', 'model']) &&
        typeof each['member'] === 'string' &&
        typeof each['entry'] === 'boolean' &&
        typeof each['model'] === 'string',
    ) &&
    Array.isArray(tools) &&
    tools.every(
      (each) =>
        isRecord(each) &&
        keysAre(each, ['module', 'tool', 'model', 'rungs']) &&
        typeof each['module'] === 'string' &&
        typeof each['tool'] === 'string' &&
        typeof each['model'] === 'string' &&
        stringsOk(each['rungs']),
    ) &&
    Array.isArray(agents) &&
    agents.every(
      (each) =>
        isRecord(each) &&
        keysAre(each, ['handle', 'member']) &&
        typeof each['handle'] === 'string' &&
        typeof each['member'] === 'string',
    )
  );
}

function contractOk(value: unknown): boolean {
  return (
    isRecord(value) &&
    keysAre(value, ['major', 'minor']) &&
    Number.isInteger(value['major']) &&
    Number.isInteger(value['minor'])
  );
}

/** Whether an `app_res` body, `k` included, is of its exact form (R62). */
export function appResOk(body: Fields): boolean {
  if (body['k'] !== 'app_res' || typeof body['rid'] !== 'string' || !RID.test(body['rid'])) return false;
  if (body['ok'] === false)
    return (
      keysAre(body, ['k', 'rid', 'ok', 'reason', 'detail']) &&
      APP_REFUSALS.some((each) => each === body['reason']) &&
      textOk(body['detail'], DETAIL_MAX)
    );
  if (body['ok'] === true && keysAre(body, ['k', 'rid', 'ok', 'go'])) return body['go'] === true;
  if (body['ok'] === true && keysAre(body, ['k', 'rid', 'ok', 'upload', 'name']))
    return (
      typeof body['upload'] === 'string' && UPLOAD_ID.test(body['upload']) && textOk(body['name'], UPLOAD_NAME_MAX)
    );
  const capabilities = body['capabilities'];
  return (
    body['ok'] === true &&
    keysAre(body, ['k', 'rid', 'ok', 'contract', 'capabilities', 'version', 'bundle', 'run']) &&
    contractOk(body['contract']) &&
    stringsOk(capabilities) &&
    capabilities.every((each) => STATED.some((stated) => stated === each)) &&
    typeof body['version'] === 'string' &&
    typeof body['bundle'] === 'string' &&
    runOk(body['run'])
  );
}

/** What the relay reads of the daemon's applications over loopback (channel-control.ts's LoopbackControl). */
export interface AppsControl {
  /** `GET /v1/apps`, bounded by `boundMs`. */
  apps(boundMs: number): Promise<AppsResponse>;
  /** `GET /v1/apps/run?app=`'s run, bounded by `boundMs`; the daemon's refusal as `{ok: false, status, reason}`. */
  appRun(
    slug: string,
    boundMs: number,
  ): Promise<
    | { readonly ok: true; readonly run: AppRunState }
    | { readonly ok: false; readonly status: number; readonly reason: string }
  >;
  /**
   * `POST /v1/apps/run {app}`'s stream, the whole of it bounded by `boundMs`: its events to `onEvent`, then `onEnd`
   * once, with the daemon's refusal of the request (its status and reason) or the error that ended the stream, if any.
   */
  launchApp(
    slug: string,
    boundMs: number,
    onEvent: (event: AppRunEvent) => void,
    onEnd: (end: AppLaunchEnd) => void,
  ): () => void;
}

/** How a launch's stream ended. */
export type AppLaunchEnd =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly reason: string }
  | { readonly ok: false; readonly error: unknown };

/** What the relay tells the requests of a session and of the machine. */
export interface AppRequestsDeps {
  readonly logger: Logger;
  /** Milliseconds, monotonic enough to share one bound between two reads. */
  readonly now: () => number;
  readonly control: AppsControl;
  /** The machine's launch switch for the current binding, read at every request (R63). */
  readonly launchOn: () => Promise<boolean>;
  /** What the session may do now besides launching (R62's last sentence), from the channels mode and file storage. */
  readonly granted: () => Promise<readonly Exclude<StatedCapability, 'run.launch'>[]>;
}

/** The session asking, as the relay knows it: its caller, its role, and a way to answer it. */
export interface AppAsker {
  readonly cal: string;
  readonly role: Role;
}

function cut(text: string): string {
  return text.slice(0, DETAIL_MAX);
}

/** A launch's last event, as the answer names it (R62): undefined while none has ended it. */
type Ending =
  | { readonly kind: 'run'; readonly run: AppRunState }
  | { readonly kind: 'refused'; readonly reason: AppRefusal; readonly detail: string };

function endingOf(event: AppRunEvent): Ending | undefined {
  if (event.type === 'run') return { kind: 'run', run: event.run };
  if (event.type !== 'error') return undefined;
  if (event.reason === 'licences_not_agreed')
    return {
      kind: 'refused',
      reason: 'licences',
      detail: 'Open the application on the server once (asha --app <slug>) and agree to its licences there.',
    };
  if (event.reason === 'partly_up')
    return {
      kind: 'refused',
      reason: 'partly-up',
      detail: 'Some of the team is running: stop the team, then start it.',
    };
  return { kind: 'refused', reason: 'failed', detail: cut(`the launch failed: ${event.reason}`) };
}

/**
 * The host's answers to `app_req` (R62, R63): one per host, so one launch at a time across every session. Never
 * rejects: a failure of the daemon's answer is logged and answered `failed`.
 */
export class AppRequests {
  private launching = false;

  constructor(private readonly deps: AppRequestsDeps) {}

  /** Answers one request, by `answer`, once. An operator's never reaches here: the registry names `owner` only. */
  async handle(asker: AppAsker, request: AppRequest, answer: (answer: AppAnswer) => void): Promise<void> {
    try {
      if (request.op === 'state') answer(await this.state(request));
      else await this.launch(asker, request, answer);
    } catch (error) {
      this.deps.logger.error('cloud.app_request_failed', { op: request.op, app: request.app, cal: asker.cal, error });
      answer({ rid: request.rid, ok: false, reason: 'failed', detail: 'the server could not answer' });
    }
  }

  /** What the session may do now (R62): the granted names, and `run.launch` while the switch is on, sorted. */
  private async capabilities(): Promise<StatedCapability[]> {
    const [granted, on] = await Promise.all([this.deps.granted(), this.deps.launchOn()]);
    return [...granted, ...(on ? (['run.launch'] as const) : [])].sort(byCodeUnit);
  }

  /** The application's entry in `GET /v1/apps`, or the refusal for its absence or its state. */
  private async entry(
    request: AppRequest,
    boundMs: number,
  ): Promise<
    | { readonly ok: true; readonly apps: AppsResponse; readonly bundle: string }
    | Extract<AppAnswer, { readonly ok: false }>
  > {
    const apps = await this.deps.control.apps(boundMs);
    const found = apps.apps.find((each) => each.slug === request.app);
    if (found === undefined)
      return {
        rid: request.rid,
        ok: false,
        reason: 'unknown-app',
        detail: 'No application of that name is installed.',
      };
    if (found.state !== 'ready') return { rid: request.rid, ok: false, reason: 'not-ready', detail: cut(found.state) };
    return { ok: true, apps, bundle: found.bundle };
  }

  private async answerOf(
    request: AppRequest,
    apps: AppsResponse,
    bundle: string,
    run: AppRunState,
  ): Promise<AppAnswer> {
    return {
      rid: request.rid,
      ok: true,
      contract: { major: apps.contract.major, minor: apps.contract.minor },
      capabilities: await this.capabilities(),
      version: apps.version,
      bundle,
      run,
    };
  }

  /** `state` (R63): both reads within 3 s together. */
  private async state(request: AppRequest): Promise<AppAnswer> {
    const started = this.deps.now();
    const found = await this.entry(request, STATE_BOUND_MS);
    if (!found.ok) return found;
    // Whole milliseconds: now() is a high-resolution clock, and a fractional bound failed every website open of an
    // application on Prod (2026-12-04, ERR_OUT_OF_RANGE from AbortSignal.timeout).
    const left = Math.max(1, Math.ceil(STATE_BOUND_MS - (this.deps.now() - started)));
    const run = await this.deps.control.appRun(request.app, left);
    if (!run.ok) return refusalOfStatus(request.rid, run.status, run.reason);
    return this.answerOf(request, found.apps, found.bundle, run.run);
  }

  /** `launch` (R63): the switch first, then one at a time, then the stream within 15 minutes; logged with its outcome. */
  private async launch(asker: AppAsker, request: AppRequest, answer: (answer: AppAnswer) => void): Promise<void> {
    const done = (given: AppAnswer): void => {
      this.deps.logger.info('cloud.app_launch', {
        cal: asker.cal,
        role: asker.role,
        app: request.app,
        outcome: given.ok ? 'ok' : given.reason,
      });
      answer(given);
    };
    if (!(await this.deps.launchOn())) {
      done({
        rid: request.rid,
        ok: false,
        reason: 'switch-off',
        detail: 'Launches from the website are off on this server.',
      });
      return;
    }
    if (this.launching) {
      done({ rid: request.rid, ok: false, reason: 'busy', detail: 'Another launch is under way on this server.' });
      return;
    }
    this.launching = true;
    try {
      const found = await this.entry(request, STATE_BOUND_MS);
      if (!found.ok) {
        done(found);
        return;
      }
      done(await this.stream(request, found.apps, found.bundle));
    } finally {
      this.launching = false;
    }
  }

  /** The launch's stream to its end, as the answer it gives. */
  private async stream(request: AppRequest, apps: AppsResponse, bundle: string): Promise<AppAnswer> {
    const ended = await new Promise<{ readonly end: AppLaunchEnd; readonly ending: Ending | undefined }>((resolve) => {
      let ending: Ending | undefined;
      this.deps.control.launchApp(
        request.app,
        LAUNCH_BOUND_MS,
        (event) => {
          ending = endingOf(event) ?? ending;
        },
        (end) => {
          resolve({ end, ending });
        },
      );
    });
    const { end, ending } = ended;
    if ('error' in end) {
      this.deps.logger.error('cloud.app_launch_failed', { app: request.app, error: end.error });
      return { rid: request.rid, ok: false, reason: 'failed', detail: 'the launch did not finish' };
    }
    if (!end.ok) return refusalOfStatus(request.rid, end.status, end.reason);
    if (ending === undefined) {
      this.deps.logger.error('cloud.app_launch_failed', {
        app: request.app,
        error: new Error('the launch stream ended with neither a run nor an error'),
      });
      return { rid: request.rid, ok: false, reason: 'failed', detail: 'the launch ended without an answer' };
    }
    if (ending.kind === 'refused') return { rid: request.rid, ok: false, reason: ending.reason, detail: ending.detail };
    return this.answerOf(request, apps, bundle, ending.run);
  }
}

const NOT_FOUND = 404;
const CONFLICT = 409;

/** The daemon's refusal of a request to `/v1/apps/run` (R59, R60) as an answer: 404 unknown, 409 not ready. */
function refusalOfStatus(rid: string, status: number, reason: string): Extract<AppAnswer, { readonly ok: false }> {
  if (status === NOT_FOUND)
    return { rid, ok: false, reason: 'unknown-app', detail: 'No application of that name is installed.' };
  if (status === CONFLICT) return { rid, ok: false, reason: 'not-ready', detail: cut(reason) };
  return { rid, ok: false, reason: 'failed', detail: cut(`the server answered ${String(status)}`) };
}

/** An answer as the `app_res` body it is sent as, without `k`; checked by `appResOk` where it is queued. */
export function appResBody(answer: AppAnswer): Fields {
  return { ...answer };
}

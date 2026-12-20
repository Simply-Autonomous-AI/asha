// The two repository routes' work (docs/plans/archive/coding-agent.md R12, R20, R24, R25; known gap 15; a workspace team's,
// docs/plans/archive/coding-team.md R3, R5, R7, R21, whose director's copy-out also brings its record out): which delivery a
// request is for, the copy-in and the copy-out run for it, their stop and their bounds. The delivery is the token's
// agent's one delivery in flight whose traceparent the request carries: of the deliveries the agent holds, the one in
// the request's trace, and when the trace holds two (a busy reply's, R21, of the same conversation), the one whose
// traceparent is the request's own. A request that comes when the agent holds none, or names none it holds, is refused
// as a RepoRefusal naming the rule. The work is not tied to the agent's request: the request's close, the agent's
// container's exit or the daemon's stop ends it at its next step; a copy-in with no copy-out when the container exits
// or the daemon stops is abandoned, its base.bundle deleted. The daemon's stop waits for the work in hand (R24: a fetch
// or merge begun ends only at its own bound).

import type { CopyOutcome } from '../container-runtime/index.js';
import {
  COPY_IN_BOUND_MS,
  COPY_OUT_BOUND_MS,
  parseCopyOutRequest,
  parseTeamCopyOutRequest,
  type CopyInAnswer,
  type CopyOutAnswer,
  type RepoRefusal,
} from '../../shared/repo.js';
import { boundedSignal } from '../../shared/abort.js';
import { formatTraceparent, type TraceParent } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import {
  abandonCopyIn,
  COPY_BOUND_MS,
  copyInRepository,
  RepoTasks,
  type RepoOwner,
  type SecretScan,
} from './copy-in.js';
import { CopyOutRefused } from './copy-out.js';
import { copyOutRepository } from './deliver.js';
import type { HostGit, RepoWhere } from './git.js';
import type { PreflightResult } from './preflight.js';

/** Where the result is in the agent's container (R14, R20). */
export const RESULT_PATH = '/result/result.bundle';

/** The refusals of a request whose delivery is not found (known gap 15), in the builder's words. */
export const NO_FOLDER = "the agent's launch holds no folder, so it has no repository to copy";
export const NO_DELIVERY = 'the agent holds no delivery, so no task can copy its repository in or out';
export const NOT_HELD = "the request's traceparent names no delivery the agent holds";

/** What the supervisor knows of the token's agent (agents/index.ts `repoAgent`). */
export interface RepoAgent {
  /** Its container, which the copy-in copies into and the copy-out copies out of. */
  readonly container: string;
  /** Aborted once its container has exited. */
  readonly gone: AbortSignal;
  /** The deliveries it holds now: at most one task's, and a busy reply's beside it (R21). */
  readonly held: readonly { readonly deliveryId: string; readonly traceparent: string }[];
  /** Its launch's folder (R10), and whose it is; undefined when it has none. */
  readonly folder: { readonly owner: RepoOwner; readonly path: string } | undefined;
  /** Its workspace team's run (coding-team R3, Answered 29): its copy-in and copy-out are the team's; absent otherwise. */
  readonly run?: string;
}

/** The container runtime's half: the bundle in (R12) and the result out (R20). */
export interface RepoRuntime {
  copyBundleIn(
    name: string,
    bundle: string,
    options: { readonly timeoutMs: number; readonly signal: AbortSignal },
  ): Promise<void>;
  copyOut(
    name: string,
    path: string,
    onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>,
    signal?: AbortSignal,
  ): Promise<CopyOutcome>;
}

export interface RepoRoutesProps {
  /** The token's agent, or undefined when no live agent holds it (the guard admitted it, so a defect). */
  readonly agent: (token: string) => RepoAgent | undefined;
  readonly git: HostGit;
  /** R11 in full on a folder (preflight.ts preflight), which logs its own refusal. */
  readonly preflight: (folder: string, where: RepoWhere, signal: AbortSignal) => Promise<PreflightResult>;
  /** The user's global ignore file's lookup (git.ts lookupExcludesFile), for R24's re-check. */
  readonly lookupExcludes: () => Promise<string | undefined>;
  /** ASHA_HOME/folder-results. */
  readonly resultsRoot: string;
  /** A folder under ASHA_HOME for the copy-out's temporary repositories. */
  readonly tempRoot: string;
  /** The resolved ASHA_HOME, which the deny list names. */
  readonly ashaHome: string;
  /** The stored secret values now. */
  readonly secrets: () => readonly string[];
  readonly scanner: (secrets: readonly string[]) => SecretScan;
  readonly runtime: RepoRuntime;
  readonly logger: Logger;
  /** Milliseconds, for the copy's bound. */
  readonly now: () => number;
  /** A signal aborted after `ms`: boundedSignal (AbortSignal.timeout, rounded up) unless a test names its own. */
  readonly timeout?: (ms: number) => AbortSignal;
}

/** A stop's reason, in R16's words. */
const REQUEST_CLOSED = "the agent's request closed";
const AGENT_STOPPED = 'the agent stopped';
const DAEMON_STOPPING = 'the daemon is stopping';

/** The delivery a request is for (known gap 15), or the refusal naming the rule. */
export function deliveryFor(
  agent: RepoAgent,
  parent: TraceParent,
): { readonly delivery: string; readonly owner: RepoOwner; readonly folder: string } | RepoRefusal {
  const refused = (reason: string, detail = ''): RepoRefusal => ({ ok: false, reason, detail });
  if (agent.folder === undefined) return refused(NO_FOLDER);
  if (agent.held.length === 0) return refused(NO_DELIVERY);
  const traceparent = formatTraceparent(parent);
  const inTrace = agent.held.filter((h) => h.traceparent.split('-')[1] === parent.traceId);
  const named = inTrace.length > 1 ? inTrace.filter((h) => h.traceparent === traceparent) : inTrace;
  const [only] = named;
  if (only === undefined || named.length > 1)
    return refused(NOT_HELD, `${traceparent}; held: ${agent.held.map((h) => h.deliveryId).join(', ')}`);
  const owner = agent.run === undefined ? agent.folder.owner : { ...agent.folder.owner, run: agent.run };
  return { delivery: only.deliveryId, owner, folder: agent.folder.path };
}

/** R16's fields naming the recipe or team and the delivery. */
function whereOf(owner: RepoOwner, delivery: string): RepoWhere {
  if (owner.kind === 'recipe') return { recipe: owner.id, delivery };
  // A workspace team's run named in each of its records (coding-team R32).
  return owner.run === undefined ? { team: owner.id, delivery } : { team: owner.id, run: owner.run, delivery };
}

/** A signal aborted, with `reason` as an Error, when `source` aborts. */
function reasoned(source: AbortSignal, reason: string): AbortSignal {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort(new Error(reason));
  };
  if (source.aborted) abort();
  else source.addEventListener('abort', abort, { once: true });
  return controller.signal;
}

/**
 * The runtime's push-based copy out of the container, read as the copy-out's archive: each chunk waits for the reader
 * before the next is asked for, and a reader that stops reading stops the copy. A copy that fails, or that the bound
 * cut, is a refusal of the copy-out (R20).
 */
export function pulledArchive(
  copy: (onChunk: (chunk: Buffer) => Promise<'more' | 'stop'>) => Promise<CopyOutcome>,
  pastBound: () => boolean,
): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
      const chunks: Buffer[] = [];
      let wake: (() => void) | undefined;
      let taken: ((answer: 'more' | 'stop') => void) | undefined;
      // Changed from the copy's callbacks: an object, so neither reads as fixed where the loop tests it.
      const state = { reading: true, ended: false };
      const onChunk = (chunk: Buffer): Promise<'more' | 'stop'> => {
        if (!state.reading) return Promise.resolve('stop');
        chunks.push(chunk);
        wake?.();
        return new Promise((resolve) => (taken = resolve));
      };
      const finished = (async (): Promise<CopyOutcome> => {
        try {
          return await copy(onChunk);
        } finally {
          state.ended = true;
          wake?.();
        }
      })();
      try {
        for (;;) {
          const chunk = chunks.shift();
          if (chunk !== undefined) {
            yield chunk;
            const next = taken;
            taken = undefined;
            next?.('more');
            continue;
          }
          if (state.ended) break;
          await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
        }
        const outcome = await finished.catch((error: unknown) => {
          if (pastBound()) throw new CopyOutRefused('the copy-out ran past its bound');
          throw error;
        });
        if (!outcome.ok)
          throw new CopyOutRefused(
            pastBound() ? 'the copy-out ran past its bound' : 'the copy out of the container failed',
            outcome.detail,
          );
      } finally {
        state.reading = false;
        taken?.('stop');
        // The copy is waited for on every path, so no docker cp outlives the route.
        await finished.catch(() => undefined);
      }
    },
  };
}

/** The two routes' work, one book of tasks for every agent. */
export class RepoRoutes {
  private readonly tasks = new RepoTasks();
  /** Aborted as the daemon's stop begins. */
  private readonly stopping = new AbortController();
  /** The work in hand, which the daemon's stop waits for, each with the folder it works on (none for an abandonment). */
  private readonly working = new Map<Promise<unknown>, string | undefined>();
  /** Each task copied in and not yet copied out: its abandonment, run when its container exits or the daemon stops. */
  private readonly pending = new Map<string, () => Promise<void>>();

  constructor(private readonly props: RepoRoutesProps) {}

  private timeout(ms: number): AbortSignal {
    return (this.props.timeout ?? boundedSignal)(ms);
  }

  /** The stop of one route's work: the request's close, the container's exit, the daemon's stop, each in its words. */
  private stopOf(closed: AbortSignal, agent: RepoAgent): AbortSignal {
    return AbortSignal.any([
      reasoned(closed, REQUEST_CLOSED),
      reasoned(agent.gone, AGENT_STOPPED),
      reasoned(this.stopping.signal, DAEMON_STOPPING),
    ]);
  }

  /** Runs `work` counted as work in hand, on `folder` when it works on one. */
  private async track<T>(work: Promise<T>, folder?: string): Promise<T> {
    this.working.set(work, folder);
    try {
      return await work;
    } finally {
      this.working.delete(work);
    }
  }

  private agentOf(token: string): RepoAgent {
    const agent = this.props.agent(token);
    if (agent === undefined) throw new Error('a repository route from a token no live agent holds');
    return agent;
  }

  /** `POST /agent/v1/repo/copy-in` (R12). */
  copyIn(token: string, parent: TraceParent, closed: AbortSignal): Promise<CopyInAnswer | RepoRefusal> {
    const agent = this.agentOf(token);
    const found = deliveryFor(agent, parent);
    if ('ok' in found) return Promise.resolve(found);
    if (this.stopping.signal.aborted)
      return Promise.resolve({ ok: false, reason: `the copy-in was abandoned: ${DAEMON_STOPPING}`, detail: '' });
    return this.track(this.runCopyIn(agent, found, closed), found.folder);
  }

  private async runCopyIn(
    agent: RepoAgent,
    found: { readonly delivery: string; readonly owner: RepoOwner; readonly folder: string },
    closed: AbortSignal,
  ): Promise<CopyInAnswer | RepoRefusal> {
    const { delivery, owner } = found;
    const where = whereOf(owner, delivery);
    const deadline = this.timeout(COPY_IN_BOUND_MS);
    const stop = this.stopOf(closed, agent);
    const answer = await copyInRepository({
      git: this.props.git,
      owner,
      delivery,
      resultsRoot: this.props.resultsRoot,
      ashaHome: this.props.ashaHome,
      preflight: () => this.props.preflight(found.folder, where, AbortSignal.any([deadline, stop])),
      secrets: this.props.secrets(),
      scanner: this.props.scanner,
      copier: {
        copyBundleIn: (bundle, options) => this.props.runtime.copyBundleIn(agent.container, bundle, options),
      },
      tasks: this.tasks,
      logger: this.props.logger,
      now: this.props.now,
      stop,
      deadline,
    });
    if (answer.ok) this.watchPending(agent, owner, delivery);
    return answer;
  }

  /** A task copied in: abandoned, its base.bundle deleted, if its container exits or the daemon stops before its copy-out. */
  private watchPending(agent: RepoAgent, owner: RepoOwner, delivery: string): void {
    const abandon = async (reason: string): Promise<void> => {
      this.pending.delete(delivery);
      agent.gone.removeEventListener('abort', onGone);
      const task = this.tasks.pending(delivery);
      if (task === undefined) return;
      this.tasks.end(delivery);
      await abandonCopyIn({ owner, delivery, dir: task.dir }, 'the copy-out', reason, this.props.logger);
      // A workspace team's run that ends this way reaches the host as nothing (coding-team R27, R32): its director's
      // delivery past its bound, which stops it, or the director killed with its container.
      if (owner.run !== undefined)
        this.props.logger.warn('repo.run_abandoned', { team: owner.id, run: owner.run, delivery, reason });
    };
    const onGone = (): void => {
      void this.track(abandon(AGENT_STOPPED)).catch((error: unknown) => {
        this.props.logger.error('repo.abandon_failed', { ...whereOf(owner, delivery), error });
      });
    };
    this.pending.set(delivery, () => abandon(DAEMON_STOPPING));
    if (agent.gone.aborted) onGone();
    else agent.gone.addEventListener('abort', onGone, { once: true });
  }

  /** `POST /agent/v1/repo/copy-out` (R20, R24, R25): `body` is the request's JSON, checked here. */
  copyOut(
    token: string,
    parent: TraceParent,
    body: unknown,
    closed: AbortSignal,
  ): Promise<CopyOutAnswer | RepoRefusal> {
    const agent = this.agentOf(token);
    const found = deliveryFor(agent, parent);
    if ('ok' in found) return Promise.resolve(found);
    // A workspace team's director sends the team's body (coding-team R5); any other folder member the single agent's.
    const request = found.owner.run === undefined ? parseCopyOutRequest(body) : parseTeamCopyOutRequest(body);
    if ('problem' in request)
      return Promise.resolve({ ok: false, reason: `not accepted: copy-out refused: ${request.problem}`, detail: '' });
    // The copy-out takes the task from here: its container's exit is the copy-out's stop, no longer an abandonment.
    this.pending.delete(found.delivery);
    const deadline = this.timeout(COPY_OUT_BOUND_MS);
    /** One copy out of the agent's container, inside the route's bound and the copy's own. */
    const out = (path: string): AsyncIterable<Uint8Array> =>
      pulledArchive(
        (onChunk) =>
          this.props.runtime.copyOut(
            agent.container,
            path,
            onChunk,
            AbortSignal.any([deadline, this.timeout(COPY_BOUND_MS)]),
          ),
        () => deadline.aborted,
      );
    return this.track(
      copyOutRepository({
        git: this.props.git,
        tasks: this.tasks,
        delivery: found.delivery,
        request,
        archive: () => out(RESULT_PATH),
        ...('record' in request ? { record: () => out(request.record) } : {}),
        tempRoot: this.props.tempRoot,
        lookupExcludes: this.props.lookupExcludes,
        logger: this.props.logger,
        stop: this.stopOf(closed, agent),
        deadline,
      }),
      found.folder,
    );
  }

  /**
   * Settles once no copy-in or copy-out of `folder` is in hand (R10's launch lock is given back only then: a copy-out
   * whose fetch or merge has begun ends at its own bound, after its agent's container has exited). Never rejects.
   */
  async settled(folder: string): Promise<void> {
    for (;;) {
      const on = [...this.working].filter(([, f]) => f === folder).map(([work]) => work);
      if (on.length === 0) return;
      await Promise.allSettled(on);
    }
  }

  /**
   * The daemon's stop (R12, R24): the work in hand ends at its next step, a fetch or merge begun at its own bound, and
   * is waited for; then each task copied in with no copy-out is abandoned.
   */
  async close(): Promise<void> {
    this.stopping.abort(new Error(DAEMON_STOPPING));
    while (this.working.size > 0) await Promise.allSettled([...this.working.keys()]);
    await Promise.all([...this.pending.values()].map((abandon) => abandon()));
  }
}

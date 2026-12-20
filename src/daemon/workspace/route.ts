// The coding team's install route's work (docs/plans/archive/coding-team.md R36, R35): `POST /agent/v1/workspace/install`,
// asked by the folder member of a workspace team alone, once a run, after the profile is accepted and before the
// baseline. The daemon refuses any other token, a pack that lists no package registry, a body that is not exactly
// {manager, inputs, timeoutMs} with a manager of the two, and a second request in the run; then it runs the install
// (install.ts runInstall), whose own refusals (an input that is no regular file of at most 1 MiB) are answered too.
// The run's director's container is the one the inputs are read out of; where the run's volumes and the pack's hosts
// are is the supervisor's (`place`). Every refusal is expected data, answered as a RepoRefusal; anything else throws.

import type { RepoRefusal } from '../../shared/repo.js';
import { parseInstallRequest, type InstallAnswer, type InstallRequest } from '../../shared/workspace.js';
import { NO_FOLDER, type RepoAgent } from '../repo/routes.js';
import { InstallRefused, InstallsAsked, type InstallTarget } from './install.js';

/** The refusals the plan does not word, in the builder's words. */
export const INSTALL_NO_RUN = "the agent's launch is no workspace team's run, so it has no install";
export const INSTALL_NO_HOSTS = 'the team lists no package registry, so it has no install';
export const INSTALL_ASKED = 'this run has had its install';
export const INSTALL_STOPPED_RUN = 'this run has stopped';
const REQUEST_REFUSED = 'the install request is refused';

/** Where a run's install happens beside its director's container: the image, the run's two volumes, the pack's hosts. */
export type InstallPlace = Omit<InstallTarget, 'run' | 'director'>;

export interface InstallRouteProps {
  /** The token's agent, or undefined when no live agent holds it (the guard admitted it, so a defect). */
  readonly agent: (token: string) => RepoAgent | undefined;
  /** The run's place: its director's image and volumes, and its pack's hosts (R35). */
  readonly place: (agent: RepoAgent & { readonly run: string }) => InstallPlace;
  /** R36's two stages (install.ts runInstall, its runtime, networks and logger bound), aborted by the run's stop. */
  readonly install: (target: InstallTarget, request: InstallRequest, signal: AbortSignal) => Promise<InstallAnswer>;
  /** R8's kill at the team's stop (install.ts stopInstall): `controller` aborted, both containers and the network gone. */
  readonly stop: (run: string, controller: AbortController) => Promise<void>;
}

const refused = (reason: string, detail = ''): RepoRefusal => ({ ok: false, reason, detail });

/** The route's work, one book of the runs that have had their install. */
export class InstallRoute {
  private readonly asked = new InstallsAsked();
  /** Each run's stop, which aborts its install in flight (R8). */
  private readonly controllers = new Map<string, AbortController>();
  /** The runs whose team has stopped: an install asked after is refused. */
  private readonly stopped = new Set<string>();

  constructor(private readonly props: InstallRouteProps) {}

  /** One request: its answer, or the refusal naming the rule (R36). */
  async install(token: string, body: unknown): Promise<InstallAnswer | RepoRefusal> {
    const agent = this.props.agent(token);
    if (agent === undefined) throw new Error('the install route from a token no live agent holds');
    if (agent.folder === undefined) return refused(NO_FOLDER);
    const { run } = agent;
    if (run === undefined) return refused(INSTALL_NO_RUN);
    if (this.stopped.has(run)) return refused(INSTALL_STOPPED_RUN);
    const place = this.props.place({ ...agent, run });
    if (place.hosts.length === 0) return refused(INSTALL_NO_HOSTS);
    const request = parseInstallRequest(body);
    if ('problem' in request) return refused(`${REQUEST_REFUSED}: ${request.problem}`);
    try {
      this.asked.take(run);
      return await this.props.install(
        { run, director: agent.container, ...place },
        request,
        this.controller(run).signal,
      );
    } catch (error) {
      if (error instanceof InstallRefused) return refused(error.reason, error.detail);
      throw error;
    }
  }

  /** Forgets `run`'s install, so it may be asked again. */
  forget(run: string): void {
    this.asked.forget(run);
  }

  /**
   * `run`'s install stopped with its team (R8), before its volumes go: its install in flight aborted, both stage
   * containers killed and removed and the fetch network closed (`props.stop`), and any later request refused.
   */
  async stop(run: string): Promise<void> {
    this.stopped.add(run);
    const controller = this.controller(run);
    this.controllers.delete(run);
    this.asked.forget(run);
    await this.props.stop(run, controller);
  }

  private controller(run: string): AbortController {
    let controller = this.controllers.get(run);
    if (controller === undefined) {
      controller = new AbortController();
      this.controllers.set(run, controller);
    }
    return controller;
  }
}

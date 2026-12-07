// The applications' control routes (docs/plans/applications.md, Version 1, R58 to R60): `GET /v1/apps`, what the daemon
// serves, the contract and the local host's capabilities; `GET /v1/apps/run?app=`, an application's run on the channel
// the server names for it (`app-<slug>`) with its newest 50 messages; and `POST /v1/apps/run`, its team started there by
// the launch `POST /v1/agents` performs, streamed. Everything they read is injected (PRINCIPLES §10): the launcher, the
// agents online, the channel's history and the team's roster, so the logic runs with no daemon (A43).

import type {
  AppHistoryMessage,
  AppRunEvent,
  AppRunState,
  AppsResponse,
  LaunchEvent,
  MessageKind,
  ReturnedFile,
} from '../../shared/protocol.js';
import type { ModuleManifest } from '../../shared/modules.js';
import { NO_MODEL } from '../definitions/index.js';
import { appState, appSummary, type LoadedApp } from './index.js';

/**
 * The contract the local host speaks, contract 1.3 of src/app-kit/contract.ts (`CONTRACT`), which this Node program
 * cannot import (it names DOM types); tests/unit/app-shell-local-host.dom.test.ts holds the two equal.
 */
export const APPS_CONTRACT = { major: 1, minor: 3 } as const;

/** The local host's capabilities (R58): all six of contract 1.0's `CAPABILITIES`, sorted; held equal as APPS_CONTRACT is. */
export const LOCAL_CAPABILITIES = [
  'channels.say',
  'channels.watch',
  'files.attach',
  'files.view',
  'licences.agree',
  'run.launch',
] as const;

/** R59: the most history messages a run's answer holds, as the relay's history (R10). */
const HISTORY_MESSAGES = 50;

/** The channel the server names for an application's run (decided 3): `app-<slug>`, at most 32 characters (R54). */
export function appChannel(slug: string): string {
  return `app-${slug}`;
}

/** A team's roster as its team.json and recipes give it (R59). */
export interface TeamRoster {
  readonly members: readonly { readonly member: string; readonly entry: boolean; readonly model: string }[];
  readonly tools: AppRunState['tools'];
}

/** What {@link rosterOf} reads of a team: its entry and each member's recipe. */
export interface RosterTeam {
  readonly entry: string;
  readonly members: readonly {
    readonly name: string;
    readonly recipe: {
      readonly model: string | null;
      readonly modelLadder: string | null;
      readonly modules: readonly string[];
    };
  }[];
}

/**
 * A team's roster (R59): each member, the entry marked, with its recipe's chat model (its ladder's id for a recipe that
 * names a ladder, {@link NO_MODEL} for one that names none); and each pack command its recipes grant whose ladder has a rung that loads a model, by first grant,
 * with the default rung's id and every rung's. A grant of a module `manifestOf` does not know, or of a command it does
 * not hold, is a team the daemon could not launch: it throws, naming it.
 */
export function rosterOf(team: RosterTeam, manifestOf: (id: string) => ModuleManifest | undefined): TeamRoster {
  const members = team.members.map((each) => {
    // A recipe names at most one of a model and a ladder (model-ladder R12); neither is a scripted member's that names
    // no model (stage-e2e G3), shown as NO_MODEL: the roster's model is a string on the wire.
    const model = each.recipe.model ?? each.recipe.modelLadder ?? NO_MODEL;
    return { member: each.name, entry: each.name === team.entry, model };
  });
  const granted = [...new Set(team.members.flatMap((each) => each.recipe.modules))];
  const tools = granted.flatMap((grant): TeamRoster['tools'] => {
    const [module, tool] = grant.split('/');
    if (module === undefined || tool === undefined) throw new Error(`the grant ${grant} names no <module>/<tool>`);
    const manifest = manifestOf(module);
    if (manifest === undefined) throw new Error(`the grant ${grant} names a module the daemon does not hold`);
    if (manifest.kind !== 'TeamPack') return [];
    const command = manifest.commands.find((each) => each.name === tool);
    if (command === undefined) throw new Error(`the grant ${grant} names a command ${module} does not hold`);
    const ladder = command.ladder;
    if (ladder === undefined || !ladder.rungs.some((rung) => rung.models.length > 0)) return [];
    return [{ module, tool, model: ladder.default, rungs: ladder.rungs.map((rung) => rung.value) }];
  });
  return { members, tools };
}

/** An agent online on a channel: its handle (`<member>-<n>`). */
interface OnlineHandle {
  readonly handle: string;
}

export interface AppRunsDeps {
  /** The applications the daemon loaded at its start. */
  readonly apps: () => readonly LoadedApp[];
  /** Whether the daemon can launch the team `id`. */
  readonly teamInstalled: (id: string) => Promise<boolean>;
  /** The team's roster (R59), read now. */
  readonly roster: (team: string) => Promise<TeamRoster>;
  /** The agents online on `channel` now. */
  readonly online: (channel: string) => readonly OnlineHandle[];
  /** Every record of the channel's two newest transcript day files, oldest first (the relay's history reader). */
  readonly history: (channel: string) => Promise<readonly unknown[]>;
  /**
   * The launch `POST /v1/agents` performs for `{ team, channel }`, its events given to `write` as it streams them;
   * resolves once it has ended, in `team_launched` or an `error` (a refusal for licences among them), never rejecting.
   */
  readonly launch: (team: string, channel: string, write: (event: LaunchEvent) => void) => Promise<void>;
  readonly version: string;
  readonly build: string;
}

/** A refusal before a stream's head: its status and body. */
export interface AppRefusal {
  readonly status: number;
  readonly body: { readonly error: string; readonly reason: string };
}

/** One launch in flight on an application's channel: the events so far, the streams following it, and its end. */
interface InFlight {
  readonly events: AppRunEvent[];
  readonly followers: Set<(event: AppRunEvent) => void>;
  readonly done: Promise<void>;
}

/**
 * A handle's number, as a team member joins its channel (`<member>-<n>`). Matches `"-1"` of `"director-1"`; rejects
 * `"director"` and `"-a"`. https://regex101.com/?regex=-%5Cd%2B%24&testString=director-12
 */
const HANDLE_NUMBER = /-\d+$/;

/** The member a handle names: its base, `director` of `director-1`. */
function memberOf(handle: string): string {
  return handle.replace(HANDLE_NUMBER, '');
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const KINDS: readonly string[] = ['input', 'internal', 'output', 'status'];

function returnedFile(value: unknown): ReturnedFile | undefined {
  if (!isRecord(value)) return undefined;
  const { id, name, size, sha256 } = value;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof sha256 !== 'string') return undefined;
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) return undefined;
  return { id, name, size, sha256 };
}

/**
 * A transcript record as a history message (R59), or undefined for any other line: the channel's message shape, as the
 * relay's history reads it (a message line, its conversation and user both given or both absent), with its returned
 * files.
 */
export function historyMessage(record: unknown): AppHistoryMessage | undefined {
  if (!isRecord(record) || record['type'] !== 'message') return undefined;
  const { id, from, to, kind, text, at, conversation, user } = record;
  if (typeof id !== 'string' || typeof from !== 'string' || typeof text !== 'string' || typeof at !== 'string')
    return undefined;
  if (to !== null && typeof to !== 'string') return undefined;
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return undefined;
  const inConversation = typeof conversation === 'string' && typeof user === 'string';
  if (!inConversation && !(conversation === null && user === undefined)) return undefined;
  const files = Array.isArray(record['files']) ? record['files'].map(returnedFile) : [];
  return {
    id,
    from,
    to,
    kind: kind as MessageKind,
    text,
    at,
    conversation: inConversation ? conversation : null,
    user: inConversation ? user : null,
    asks: record['asks'] === true,
    files: files.filter((each): each is ReturnedFile => each !== undefined),
  };
}

/** The routes' logic, one instance a daemon: it holds the launches in flight, so two requests start one team (R60). */
export class AppRuns {
  private readonly inFlight = new Map<string, InFlight>();

  constructor(private readonly deps: AppRunsDeps) {}

  /** `GET /v1/apps` (R58): every application with its state computed now. */
  async list(): Promise<AppsResponse> {
    return {
      contract: APPS_CONTRACT,
      capabilities: LOCAL_CAPABILITIES,
      version: this.deps.version,
      build: this.deps.build,
      apps: await Promise.all(this.deps.apps().map((app) => appSummary(app, this.deps.teamInstalled))),
    };
  }

  /** The ready application of `slug`, or the refusal: 404 for an unknown slug, 409 with its state for one not ready. */
  private async ready(slug: string): Promise<LoadedApp | AppRefusal> {
    const app = this.deps.apps().find((each) => each.application.slug === slug);
    if (app === undefined)
      return { status: 404, body: { error: `no application ${JSON.stringify(slug)}`, reason: 'unknown_app' } };
    const state = await appState(app, this.deps.teamInstalled);
    if (state !== 'ready')
      return { status: 409, body: { error: `the application ${slug} is ${state}`, reason: state } };
    return app;
  }

  /** The run as it is now (R59): its roster, tools, and the roster's agents online on its channel. */
  private async state(app: LoadedApp): Promise<AppRunState> {
    const team = app.application.teams[0];
    if (team === undefined) throw new Error(`the application ${app.application.slug} names no team`);
    const channel = appChannel(app.application.slug);
    const roster = await this.deps.roster(team);
    const members = new Set(roster.members.map((each) => each.member));
    const agents = this.deps
      .online(channel)
      .map((each) => ({ handle: each.handle, member: memberOf(each.handle) }))
      .filter((each) => members.has(each.member));
    const up = roster.members.every((each) => agents.some((agent) => agent.member === each.member));
    return { app: app.application.slug, team, channel, up, roster: roster.members, tools: roster.tools, agents };
  }

  /** `GET /v1/apps/run?app=` (R59): the run and the channel's newest 50 messages, oldest first; or the refusal. */
  async run(
    slug: string,
  ): Promise<
    { readonly run: AppRunState; readonly history: readonly AppHistoryMessage[] } | { readonly refused: AppRefusal }
  > {
    const app = await this.ready(slug);
    if ('status' in app) return { refused: app };
    const run = await this.state(app);
    const history = (await this.deps.history(run.channel))
      .map(historyMessage)
      .filter((each): each is AppHistoryMessage => each !== undefined)
      .slice(-HISTORY_MESSAGES);
    return { run, history };
  }

  /**
   * `POST /v1/apps/run`'s check before its stream (R60): the ready application, or the refusal. The stream itself is
   * {@link start}'s.
   */
  async check(slug: string): Promise<LoadedApp | AppRefusal> {
    return this.ready(slug);
  }

  /**
   * `POST /v1/apps/run`'s stream (R60): every member online, the `run` at once; some, `partly_up` and nothing started;
   * none, the team launched on the channel, its events given to `write` as they come, ending in `run` once every member
   * is online, or in the launch's own `error`. A second request while a launch is in flight follows that launch: it is
   * given every event so far and every later one, and ends as the first does. Resolves once the stream has ended.
   */
  async start(app: LoadedApp, write: (event: AppRunEvent) => void): Promise<void> {
    const slug = app.application.slug;
    // Registered before the first await, so a request that comes while this one reads the run follows it (R60: two
    // requests at once start one team).
    const running = this.inFlight.get(slug) ?? this.begin(app);
    running.events.forEach(write);
    running.followers.add(write);
    await running.done;
  }

  /** A new stream of the application's run, registered as in flight until it ends. */
  private begin(app: LoadedApp): InFlight {
    const slug = app.application.slug;
    const events: AppRunEvent[] = [];
    const followers = new Set<(event: AppRunEvent) => void>();
    const send = (event: AppRunEvent): void => {
      events.push(event);
      followers.forEach((each) => {
        each(event);
      });
    };
    const done = this.decide(app, send).finally(() => {
      this.inFlight.delete(slug);
    });
    const entry: InFlight = { events, followers, done };
    this.inFlight.set(slug, entry);
    return entry;
  }

  /** Up: the run; partly up: `partly_up`, nothing started; down: the launch. */
  private async decide(app: LoadedApp, send: (event: AppRunEvent) => void): Promise<void> {
    const now = await this.state(app);
    if (now.up) {
      send({ type: 'run', run: now });
      return;
    }
    if (now.agents.length > 0) {
      send({
        type: 'error',
        reason: 'partly_up',
        detail: `${String(now.agents.length)} of ${String(now.roster.length)} members are online on ${now.channel}: stop the team, then start it`,
      });
      return;
    }
    await this.launch(app, now, send);
  }

  /** The launch and its last event: `run` after `team_launched`; nothing more after an `error`. */
  private async launch(app: LoadedApp, now: AppRunState, send: (event: AppRunEvent) => void): Promise<void> {
    const seen = { launched: false };
    await this.deps.launch(now.team, now.channel, (event) => {
      if (event.type === 'team_launched') seen.launched = true;
      send(event);
    });
    if (seen.launched) send({ type: 'run', run: await this.state(app) });
  }
}

// The applications' control routes (docs/plans/archive/applications.md, Version 1, R58 to R60): `GET /v1/apps`, what the daemon
// serves, the contract and the local host's capabilities; `GET /v1/apps/run?app=`, an application's run on the channel
// the server names for it (`app-<slug>`) with its newest 50 messages; and `POST /v1/apps/run`, its team started there by
// the launch `POST /v1/agents` performs, streamed. Everything they read is injected (PRINCIPLES §10): the launcher, the
// agents online, the channel's history and the team's roster, so the logic runs with no daemon (A43).

import {
  SEND_LABEL,
  type AppHistoryMessage,
  type AppRunEvent,
  type AppRunState,
  type AppsResponse,
  type LaunchEvent,
  type MessageKind,
  type ReturnedFile,
  type WatchEvent,
} from '../../shared/protocol.js';
import type { ApplicationDeclaration, ModuleManifest } from '../../shared/modules.js';
import type { Channels } from '../channel/index.js';
import { NO_MODEL } from '../definitions/index.js';
import { appState, appSummary, type LoadedApp } from './index.js';

/**
 * The contract the local host speaks, contract 1.6 of src/app-kit/contract.ts (`CONTRACT`), which this Node program
 * cannot import (it names DOM types); tests/unit/app-shell-local-host.dom.test.ts holds the two equal.
 */
export const APPS_CONTRACT = { major: 1, minor: 6 } as const;

/**
 * The local host's capabilities (R58): all of the contract's `CAPABILITIES`, sorted; held equal as APPS_CONTRACT is. The
 * list is the server's; the shell gives `api.call` to the page of an application with an API alone (chat step 9).
 */
export const LOCAL_CAPABILITIES = [
  'api.call',
  'channels.say',
  'channels.watch',
  'files.attach',
  'files.view',
  'licences.agree',
  'modules.setup',
  'run.launch',
] as const;

/** R59: the most history messages a run's answer holds, as the relay's history (R10). */
const HISTORY_MESSAGES = 50;

/** The channel the server names for an application's run (decided 3): `app-<slug>`, at most 32 characters (R54). */
export function appChannel(slug: string): string {
  return `app-${slug}`;
}

/** Whether a channel is an application's: the server names no other channel `app-…` (R59). */
export function isAppChannel(channel: string): boolean {
  return channel.startsWith(appChannel(''));
}

/** The slug of the application whose channel this is, `chat` for `app-chat`; undefined for a channel that is none's. */
export function appOfChannel(channel: string): string | undefined {
  return isAppChannel(channel) ? channel.slice(appChannel('').length) : undefined;
}

/** The user a conversation belongs to, as the channel holds it; undefined for a conversation it does not hold. */
type AskerOf = (conversation: string) => string | undefined;

/** One known kind of `GET /v1/channel` event: whether `user` may receive it. */
type WatchRule<E> = (event: E, user: string, askerOf: AskerOf) => boolean;

/** A kind of event that names no person and no conversation: the team's own, the same for every user. */
const TEAM: WatchRule<unknown> = () => true;

/** A kind of event that names its conversation and no user: `user`'s when the channel says the conversation is. */
const OWN_CONVERSATION: WatchRule<{ readonly conversation: string }> = (event, user, askerOf) =>
  askerOf(event.conversation) === user;

/**
 * What an application key of an application with an API (docs/plans/chat.md R5) receives of `GET /v1/channel`, kind by
 * kind. A kind is here or it is not sent: an event is sent only when it is of a known kind and, for a kind that names a
 * person or a conversation, that one is the key's user's, so a kind added to the channel later reaches no key until
 * someone decides it here. The `Record` type makes that a compile error as well.
 *
 * - `watching`, `agent_joined`, `agent_left`: the channel's name and agents' handles, and the harness's reason an
 *   agent left; no person and no conversation, the same for every user, and what tells the page the team is up.
 * - `message`: its own user's alone. A message of no conversation, an agent's presence status, names no user, so no
 *   user's own: dropped (the page uses none).
 * - `model_start`, `model_delta`, `model_done`, `tool_start`, `tool_progress`, `tool_done`: they name their
 *   conversation and not its user: the user's when the channel says its asker is, and of a conversation the channel
 *   does not hold, dropped.
 * - `error`: the channel sends its watchers none, so none is known to be anyone's: dropped.
 */
const WATCH_RULES: { readonly [K in WatchEvent['type']]: WatchRule<Extract<WatchEvent, { readonly type: K }>> } = {
  watching: TEAM,
  agent_joined: TEAM,
  agent_left: TEAM,
  message: (event, user) => event.message.conversation !== null && event.message.user === user,
  model_start: OWN_CONVERSATION,
  model_delta: OWN_CONVERSATION,
  model_done: OWN_CONVERSATION,
  tool_start: OWN_CONVERSATION,
  tool_progress: OWN_CONVERSATION,
  tool_done: OWN_CONVERSATION,
  error: () => false,
};

/**
 * Whether `event` of `GET /v1/channel` is one `user` may receive: of a known kind, and `user`'s own where it names a
 * person or a conversation ({@link WATCH_RULES}). The one decision every event sent to such a watcher passes.
 */
export function watchedBy(event: WatchEvent, user: string, askerOf: AskerOf): boolean {
  // An own property alone: an event whose kind is a name every object has is of no known kind.
  if (!Object.hasOwn(WATCH_RULES, event.type)) return false;
  // The table is typed kind by kind; looked up by the event's own kind it is the rule for exactly that event.
  return (WATCH_RULES[event.type] as WatchRule<WatchEvent>)(event, user, askerOf);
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

/**
 * Why an application's API cannot be served by the team it starts (docs/plans/chat.md, design 5.2, R6, R23, R33; steps 5
 * and 7): the member it names to answer the page's calls is not one of the roster's, or the roster lists it more than
 * once, when two copies would each hold part of a user's data and a call would go to whichever joined last. Undefined
 * when it has no API, or names a member the roster holds exactly once. The declaration is read where the team is,
 * because only here is the team's roster known.
 */
export function apiMemberProblem(
  application: Pick<ApplicationDeclaration, 'slug' | 'api'>,
  roster: TeamRoster,
): string | undefined {
  const api = application.api;
  if (api === undefined) return undefined;
  const listed = roster.members.filter((each) => each.member === api.member).length;
  if (listed === 1) return undefined;
  const named = `the application ${application.slug} names api member ${api.member}`;
  return listed === 0
    ? `${named}, which is not a member of its team`
    : `${named}, which its team lists ${String(listed)} times; exactly one agent must serve it`;
}

/**
 * Whether the team of the application `slug` has members on its channel now, online or suspended for a restart (chat
 * step 7, finding 6): what tells an API member that is away for a moment from a team that is gone, so that a call made
 * meanwhile is told to try again only in the first case.
 */
export function teamRuns(channels: Pick<Channels, 'existing'>, slug: string): boolean {
  return (channels.existing(appChannel(slug))?.handles().length ?? 0) > 0;
}

/**
 * The handles of `member` that are members of the channel of the application `slug` now, online or suspended for a
 * restart (chat step 7, R35): what says which agent may serve the application's API, since a stream that closed or one
 * that has not is no word on whether its agent is still the application's. None once the member has left the channel.
 */
export function memberHandles(channels: Pick<Channels, 'existing'>, slug: string, member: string): string[] {
  return (channels.existing(appChannel(slug))?.handles() ?? []).filter((handle) => memberOf(handle) === member);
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
  /**
   * Why nothing may launch onto `channel` now, when the daemon or the channel is being stopped (chat step 10, R49);
   * undefined when launches are open. A start made while it is given is `stopped`, and a launch that fails while it is
   * given failed because of it.
   */
  readonly stopping: (channel: string) => string | undefined;
  readonly version: string;
  readonly build: string;
}

/** A refusal before a stream's head: its status and body. */
export interface AppRefusal {
  readonly status: number;
  readonly body: { readonly error: string; readonly reason: string };
}

/**
 * One launch in flight on an application's channel: the events so far, the streams following it, and its end. Once
 * `cancelled`, it is in the map no longer, says nothing more and starts nothing (R49).
 */
interface InFlight {
  readonly events: AppRunEvent[];
  readonly followers: Set<(event: AppRunEvent) => void>;
  done: Promise<void>;
  cancelled: boolean;
}

/**
 * A handle's number, as a team member joins its channel (`<member>-<n>`). Matches `"-1"` of `"director-1"`, its digits
 * `1`; rejects `"director"` and `"-a"`. https://regex101.com/?regex=-(%5Cd%2B)%24&testString=director-12
 */
const HANDLE_NUMBER = /-(\d+)$/;

/** The member a handle names: its base, `director` of `director-1`. */
export function memberOf(handle: string): string {
  return handle.replace(HANDLE_NUMBER, '');
}

/**
 * A handle's number, `12` of `director-12`: the order in which the members of one base joined their channel, the first
 * the lowest (the channel counts up from 1 for each base and never reuses a number). A handle with no number is none
 * the channel made, and a defect.
 */
export function handleNumber(handle: string): number {
  const digits = HANDLE_NUMBER.exec(handle)?.[1];
  if (digits === undefined) throw new Error(`the handle ${handle} has no number`);
  return Number(digits);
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
  // The conversation's thread (chat step 9, R17), only as the rule's label: a line is trusted no more than it was.
  const thread = record['thread'];
  return {
    id,
    from,
    to,
    kind: kind as MessageKind,
    text,
    at,
    conversation: inConversation ? conversation : null,
    user: inConversation ? user : null,
    ...(typeof thread === 'string' && SEND_LABEL.test(thread) ? { thread } : {}),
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

  /**
   * The ready application of `slug`, or the refusal: 404 for an unknown slug, 409 with its state for one not ready, and
   * 409 `api_member_missing` for one whose API member its team lacks or lists more than once (chat R23, R33), as a team
   * that is not installed is.
   */
  private async ready(slug: string): Promise<LoadedApp | AppRefusal> {
    const app = this.deps.apps().find((each) => each.application.slug === slug);
    if (app === undefined)
      return { status: 404, body: { error: `no application ${JSON.stringify(slug)}`, reason: 'unknown_app' } };
    const state = await appState(app, this.deps.teamInstalled);
    if (state !== 'ready')
      return { status: 409, body: { error: `the application ${slug} is ${state}`, reason: state } };
    const problem = await this.apiProblem(app);
    if (problem !== undefined) return { status: 409, body: { error: problem, reason: 'api_member_missing' } };
    return app;
  }

  /** Why the application's API cannot be served by its team, read from the roster as it is now; undefined for an application with no API. */
  private async apiProblem(app: LoadedApp): Promise<string | undefined> {
    const team = app.application.teams[0];
    if (app.application.api === undefined || team === undefined) return undefined;
    return apiMemberProblem(app.application, await this.deps.roster(team));
  }

  /** The run as it is now (R59): its roster, tools, and the roster's agents online on its channel. */
  private async state(app: LoadedApp): Promise<AppRunState> {
    const team = app.application.teams[0];
    if (team === undefined) throw new Error(`the application ${app.application.slug} names no team`);
    const channel = appChannel(app.application.slug);
    const roster = await this.deps.roster(team);
    // `ready` refused such an application before this; a roster that changed since is the daemon's defect.
    const problem = apiMemberProblem(app.application, roster);
    if (problem !== undefined) throw new Error(problem);
    const members = new Set(roster.members.map((each) => each.member));
    const agents = this.deps
      .online(channel)
      .map((each) => ({ handle: each.handle, member: memberOf(each.handle) }))
      .filter((each) => members.has(each.member));
    const up = roster.members.every((each) => agents.some((agent) => agent.member === each.member));
    return { app: app.application.slug, team, channel, up, roster: roster.members, tools: roster.tools, agents };
  }

  /**
   * `GET /v1/apps/run?app=` (R59): the run and the channel's newest 50 messages, oldest first; or the refusal. Given
   * `user`, the history is that user's own messages alone, the newest 50 of them: a message of no conversation, an
   * agent's presence, is no user's, so not among them. The run names no user and is the same for everyone.
   */
  async run(
    slug: string,
    user?: string,
  ): Promise<
    { readonly run: AppRunState; readonly history: readonly AppHistoryMessage[] } | { readonly refused: AppRefusal }
  > {
    const app = await this.ready(slug);
    if ('status' in app) return { refused: app };
    const run = await this.state(app);
    const history = (await this.deps.history(run.channel))
      .map(historyMessage)
      .filter((each): each is AppHistoryMessage => each !== undefined)
      .filter((each) => user === undefined || each.user === user)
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

  /**
   * The start in flight for `slug` is cancelled (R49), from the moment it was registered, the roster being read among
   * them: it launches nothing if its launch has not begun, its followers are told `stopped` once and nothing more, and a
   * start made after this is a new one. A launch that has begun is ended by the stop of its channel as it is today, which
   * the caller makes. Whether a start was cancelled.
   */
  cancel(slug: string): boolean {
    const flight = this.inFlight.get(slug);
    if (flight === undefined) return false;
    this.inFlight.delete(slug);
    flight.cancelled = true;
    const stopped: AppRunEvent = {
      type: 'error',
      reason: 'stopped',
      detail: `the team of ${slug} was stopped before it was up`,
    };
    flight.events.push(stopped);
    [...flight.followers].forEach((follower) => {
      follower(stopped);
    });
    flight.followers.clear();
    return true;
  }

  /** A new stream of the application's run, registered as in flight until it ends. */
  private begin(app: LoadedApp): InFlight {
    const slug = app.application.slug;
    const flight: InFlight = { events: [], followers: new Set(), done: Promise.resolve(), cancelled: false };
    const send = (event: AppRunEvent): void => {
      if (flight.cancelled) return;
      flight.events.push(event);
      [...flight.followers].forEach((each) => {
        each(event);
      });
    };
    this.inFlight.set(slug, flight);
    flight.done = this.decide(app, send, flight).finally(() => {
      // Not a later start's: a cancelled start is gone from the map, and its end is none of the one that took its place.
      if (this.inFlight.get(slug) === flight) this.inFlight.delete(slug);
    });
    return flight;
  }

  /** Up: the run; partly up: `partly_up`, nothing started; down: the launch; stopping: `stopped`, nothing started. */
  private async decide(app: LoadedApp, send: (event: AppRunEvent) => void, flight: InFlight): Promise<void> {
    const now = await this.state(app);
    // Cancelled while the roster was read: nothing is launched, and `cancel` has said so (R49).
    if (flight.cancelled) return;
    const stopping = this.deps.stopping(now.channel);
    if (stopping !== undefined) {
      send({ type: 'error', reason: 'stopped', detail: stopping });
      return;
    }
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
    await this.launch(app, now, send, flight);
  }

  /**
   * The launch and its last event: `run` after `team_launched`; nothing more after an `error`. A launch that fails while
   * its channel is being stopped failed because of it, and its followers are told `stopped` (R49); one whose start was
   * cancelled says nothing more.
   */
  private async launch(
    app: LoadedApp,
    now: AppRunState,
    send: (event: AppRunEvent) => void,
    flight: InFlight,
  ): Promise<void> {
    const seen = { launched: false };
    await this.deps.launch(now.team, now.channel, (event) => {
      if (event.type === 'team_launched') seen.launched = true;
      const stopping = event.type === 'error' ? this.deps.stopping(now.channel) : undefined;
      send(stopping === undefined ? event : { type: 'error', reason: 'stopped', detail: stopping });
    });
    if (seen.launched && !flight.cancelled) send({ type: 'run', run: await this.state(app) });
  }
}

// What the daemon's streams say, as lines (docs/plans/archive/portal.md R15): the one implementation of how a conversation
// settles and its outcome, and of every line the CLI prints for a conversation, a watch, a launch, a file space, an
// upload and a returned file. The CLI and the portal's page both import it, so the page shows exactly what the CLI
// prints. Browser-safe: it imports only modules that import nothing.
//
// Lines go to an Out: `stdout` (a command's output), `stderr` (✗ and ⚠ lines, always shown) and `progress` (what
// --verbose adds; the page's details area).

import {
  DEFAULT_CHANNEL,
  HARNESS_HANDLE,
  type AgreementLists,
  type ChannelMessage,
  type ChannelStopEvent,
  type ConversationEvent,
  type ConversationMessage,
  type LaunchEvent,
  type LicencesNotAgreedEvent,
  type ModelDeltaEvent,
  type ModelDoneEvent,
  type OnlinePhase,
  type ReturnedFile,
  type SpaceBounds,
  type SpaceEvent,
  type ToolDoneEvent,
  type ToolProgressEvent,
  type ToolStartEvent,
  type WatchEvent,
} from './protocol.js';
import { DEFAULT_SPACE_BOUNDS } from './allowance.js';

/** Where lines go. */
export interface Out {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly progress: (text: string) => void;
}

/** 130 is the conventional exit code for an interrupt (128 + SIGINT); only --interactive uses it (cli-interactive R6). */
export const EXIT = { ok: 0, failed: 1, usage: 2, interrupted: 130 } as const;

/**
 * A launch's phase line, `› <phase>: <detail>`: progress, printed only with --verbose — but for the model ladder's
 * choice (docs/plans/archive/model-ladder.md R7), the one choice the user did not make, and a workspace team's kept results
 * (docs/plans/archive/coding-team.md R21), the disk its records hold until the user deletes them, which are always on stderr.
 */
function printPhase(out: Out, event: { readonly phase: OnlinePhase; readonly detail: string }): void {
  const line = `› ${event.phase}: ${event.detail}\n`;
  if (event.phase === 'model_ladder' || event.phase === 'kept_results') out.stderr(line);
  else out.progress(line);
}

/** Indents the continuation lines of a multi-line message under its first line. */
function indent(text: string): string {
  return text.split('\n').join('\n    ');
}

/** The `✗` line of a stream's `error` event. */
export function errorLine(event: { readonly reason: string; readonly detail: string }): string {
  return `✗ ${event.reason}: ${event.detail}\n`;
}

/**
 * Prints model deltas as they arrive (docs/plans/archive/model-streaming.md R7): a line opening with `›`, the handle and the
 * part — `thinking`, `text`, or the tool's name — whenever the call or the part changes, then each fragment as it
 * comes. The line is ended when its call's `model_done` arrives, and before any other line (`around`).
 */
export class DeltaPrinter {
  private open: { readonly call: string; readonly part: string } | undefined;

  constructor(private readonly write: (text: string) => void) {}

  delta(event: ModelDeltaEvent): void {
    const part = event.part === 'tool_args' ? `tool ${String(event.index)}` : event.part;
    if (this.open?.call !== event.call || this.open.part !== part) {
      this.end();
      this.write(`› ${event.handle} ${event.part === 'tool_args' ? event.name : event.part}: `);
      this.open = { call: event.call, part };
    }
    this.write(event.text);
  }

  done(event: ModelDoneEvent): void {
    if (this.open?.call === event.call) this.end();
  }

  /** Ends the open delta line, if any. */
  end(): void {
    if (this.open === undefined) return;
    this.open = undefined;
    this.write('\n');
  }

  /** `out` with every output ending the open delta line first: nothing else is printed mid-line. */
  around<C extends Out>(out: C): C {
    const first =
      (write: (text: string) => void) =>
      (text: string): void => {
        this.end();
        write(text);
      };
    return { ...out, stdout: first(out.stdout), stderr: first(out.stderr), progress: first(out.progress) };
  }
}

export interface ConversationTrackerProps {
  /** The daemon reported this client's own build on /v1/health. */
  readonly sameBuild: boolean;
  /** Where the models' output is printed as it streams; null when another view prints it (model-streaming R7). */
  readonly deltas: DeltaPrinter | null;
}

/**
 * Follows one conversation. It is settled once the user's message is posted
 * and no agent holds an unacknowledged delivery in it: success if an agent
 * replied to the user, failure if every agent finished without replying — in
 * which case the harness's own reply, saying what each agent did, is what was
 * printed, and the exit code alone marks the failure. A message no agent
 * received fails at once, saying so. When not even the harness replied, the
 * cause printed is the one the stream shows: agents that left, else the
 * daemon's build.
 */
export class ConversationTracker {
  private posted = false;
  private replies = 0;
  /** The harness's own reply, saying why no agent answered, has been printed. */
  private harnessReplied = false;
  /** Agents that left the channel during this conversation, with why. */
  private readonly left: string[] = [];

  constructor(
    private readonly out: Out,
    private readonly props: ConversationTrackerProps,
  ) {}

  /** The 'message' case of `handle`: a status, an output or an internal message, printed by its kind. */
  private printMessage(message: ConversationMessage): void {
    if (message.kind === 'status') {
      // A harness notice (agent-persistence R6: a save failed) is a warning: always shown.
      if (message.from === HARNESS_HANDLE && message.text.startsWith('⚠')) this.out.stderr(`${message.text}\n`);
      else this.out.progress(`› ${message.from}: ${indent(message.text)}\n`);
    } else if (message.kind === 'output') {
      // The harness's own reply says no agent could answer: printed like any reply, but not one.
      if (message.from === HARNESS_HANDLE) this.harnessReplied = true;
      else this.replies += 1;
      this.out.progress(`› output ${message.from} → ${String(message.to)}:\n`);
      this.out.stdout(`${message.text}\n`);
      // An ask (docs/plans/archive/patterns-phase-3.md R27): the command that answers it, always shown.
      if (message.asks === true) this.out.stderr(waitingLine(message));
    } else {
      this.out.progress(`› internal ${message.from} → ${message.to ?? 'all agents'}: ${indent(message.text)}\n`);
    }
  }

  /** Prints the event. Returns an exit code once the conversation is settled. */
  handle(event: ConversationEvent): number | undefined {
    switch (event.type) {
      case 'phase':
        printPhase(this.out, event);
        return undefined;
      case 'model_delta':
        this.props.deltas?.delta(event);
        return undefined;
      case 'model_done':
        this.props.deltas?.done(event);
        return undefined;
      // A module tool call the daemon makes for an agent (portal-agent-activity R5): as progress.
      case 'tool_start':
        this.out.progress(`› tool ${toolCallWords(event)}${estimateWords(event)}\n`);
        return undefined;
      // Its progress (docs/plans/archive/image-generation.md R25), the same words as --watch's line.
      case 'tool_progress':
        this.out.progress(`› tool ${event.handle} → ${event.tool} ${toolProgressWords(event)}\n`);
        return undefined;
      case 'tool_done':
        this.out.progress(`› tool ${event.handle} → ${event.tool} ${toolOutcomeWords(event)}\n`);
        return undefined;
      case 'announced':
        this.out.progress(`› ${event.message.from}: ${indent(event.message.text)}\n`);
        if (event.resumed !== undefined)
          this.out.progress(`› ${event.message.from} resumed from state saved ${event.resumed.savedAt}\n`);
        // A cloud-granted agent brought online onto a space holding files (agent-files R7): said always.
        if (event.exposesFiles === true) this.out.stderr(cloudWarning(event.message.from, event.message.channel));
        return undefined;
      case 'posted': {
        this.posted = true;
        const { message } = event;
        const where = message.to === null ? message.channel : `${message.to} on ${message.channel}`;
        this.out.progress(`› ${message.from} → ${where}: ${indent(message.text)}\n`);
        // A message no agent received settles on the harness's reply that follows, not here.
        return event.working.length === 0 ? undefined : this.settled(event.working);
      }
      case 'message':
        this.printMessage(event.message);
        return this.settled(event.working);
      case 'status':
        return this.settled(event.working);
      case 'agent_left':
        this.out.progress(`› ${event.agent} left the channel: ${event.detail}\n`);
        this.left.push(`${event.agent} left the channel (${event.detail})`);
        return this.settled(event.working);
      case 'error':
        this.out.stderr(errorLine(event));
        return EXIT.failed;
      default: {
        const unknown: never = event;
        throw new Error(`unknown conversation event: ${JSON.stringify(unknown)}`);
      }
    }
  }

  private settled(working: readonly string[]): number | undefined {
    if (!this.posted || working.length > 0) return undefined;
    if (this.replies > 0) return EXIT.ok;
    // The harness's reply already said why nobody answered; the exit code says the command failed.
    // Without it, say the cause the stream shows, or a failure would print nothing.
    // The daemon replies when the last agent leaves, so a departure alone never explains the silence.
    if (!this.harnessReplied) {
      const left = this.left.map((line) => `${line}; `).join('');
      const cause = this.props.sameBuild
        ? 'a defect in the daemon; see its log'
        : 'the daemon runs a different build than this asha (see asha --status)';
      this.out.stderr(`✗ the conversation ended with no reply at all, not even the harness's: ${left}${cause}\n`);
    }
    return EXIT.failed;
  }
}

/**
 * The line an ask prints (docs/plans/archive/patterns-phase-3.md R27): who waits, and the command that answers it — the
 * conversation's asker as user=, the channel only when it is not `main`, `…` where the answer goes.
 */
export function waitingLine(message: Pick<ConversationMessage, 'from' | 'channel' | 'user' | 'conversation'>): string {
  const channel = message.channel === DEFAULT_CHANNEL ? '' : `channel=${message.channel} `;
  return `? ${message.from} is waiting for your answer: asha ${channel}user=${message.user} conversation=${message.conversation} message="…"\n`;
}

/** The files a reply carries (agent-files R12): an output's, in this conversation. */
export function returnedFiles(event: ConversationEvent): readonly ReturnedFile[] {
  return event.type === 'message' && event.message.kind === 'output' ? (event.message.files ?? []) : [];
}

/** The line a conversation stream that ended or was cut before it settled ends with. */
export const CONVERSATION_CLOSED = '✗ the daemon closed the conversation before it settled; see its log\n';

/** The line a stream silent past its bound ends with (STREAM_IDLE_MS). */
export function silenceLine(ms: number): string {
  return `✗ no word from the daemon for ${String(ms)} ms; see its log\n`;
}

/** A message's time as the CLI prints it: `HH:MM:SSZ`, UTC (portal-scene-chat R8 shows it the same way). */
export function clockTime(at: string): string {
  return `${at.slice(11, 19)}Z`;
}

/** Below this many milliseconds a tool call's duration is said to a tenth of a second (portal-agent-activity R5). */
const TENTHS_BELOW_MS = 10_000;
const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;

/** A tool call's duration in words (R5): `2.4 s` below 10 s, whole seconds from there (`173 s`). */
export function durationWords(ms: number): string {
  const seconds = ms / MS_PER_SECOND;
  return ms < TENTHS_BELOW_MS ? `${seconds.toFixed(1)} s` : `${String(Math.round(seconds))} s`;
}

/** The time a tool call has run so far, as a clock (R6): `m:ss` — `0:07`, `1:42`, `61:05`; never below `0:00`. */
export function elapsedClock(ms: number): string {
  const whole = Math.max(0, Math.floor(ms / MS_PER_SECOND));
  const seconds = String(whole % SECONDS_PER_MINUTE).padStart(2, '0');
  return `${String(Math.floor(whole / SECONDS_PER_MINUTE))}:${seconds}`;
}

/** Who calls which tool, and with what (R5, R6): `director-1 → generate (prompt "…", aspect square)`. */
export function toolCallWords(event: ToolStartEvent): string {
  const what = event.summary === '' ? '' : ` (${event.summary})`;
  return `${event.handle} → ${event.tool}${what}`;
}

/** What a laddered call's first run on this host says in place of an estimate (docs/plans/archive/image-generation.md R26). */
export const FIRST_RUN_WORDS = 'first run here, no estimate yet';

/**
 * A laddered call's estimate, as its start's line ends (docs/plans/archive/image-generation.md R25, R26): ` · about 30 s`, its
 * rung's time on this host; ` · first run here, no estimate yet` for a rung with none; or '' for a call with no ladder.
 */
function estimateWords(event: ToolStartEvent): string {
  if (event.estimateSeconds !== undefined) return ` · about ${String(event.estimateSeconds)} s`;
  return event.firstRunHere === true ? ` · ${FIRST_RUN_WORDS}` : '';
}

/** A span of ms as whole seconds, rounded (R25's `about <s> s left`). */
export function wholeSeconds(ms: number): number {
  return Math.round(ms / MS_PER_SECOND);
}

/** A call's time left in words (R25): `about 30 s left`, never below `about 0 s left`. */
export function leftWords(seconds: number): string {
  return `about ${String(Math.max(0, seconds))} s left`;
}

/**
 * A call's progress in words (R25): `step 3 of 16 · about 30 s left`, `left` its seconds left; `step 1 of 16` alone
 * when there is no telling (`left` undefined).
 */
export function stepWords(step: number, total: number, left: number | undefined): string {
  const done = `step ${String(step)} of ${String(total)}`;
  return left === undefined ? done : `${done} · ${leftWords(left)}`;
}

/** A progress event in words (R25): its step, its total and its `leftMs` as whole seconds, when it has one. */
export function toolProgressWords(event: ToolProgressEvent): string {
  return stepWords(event.step, event.total, event.leftMs === undefined ? undefined : wholeSeconds(event.leftMs));
}

/** How a tool call ended (R5, R6): `done in 173 s`, or `failed (timeout) after 12 s`. */
export function toolOutcomeWords(event: ToolDoneEvent): string {
  const took = durationWords(event.durationMs);
  return event.outcome === 'ok' ? `done in ${took}` : `failed (${event.outcome}) after ${took}`;
}

/**
 * One watch event as printed lines on stdout, or undefined for a model's output (printed on stderr, by a
 * DeltaPrinter, with --verbose): the UTC time, the conversation (first 8 characters of its id), the message's kind
 * (input, internal or output), sender → recipient, and the text.
 */
export function formatWatchEvent(event: Exclude<WatchEvent, { type: 'watching' | 'error' }>): string | undefined {
  switch (event.type) {
    case 'message': {
      const { message } = event;
      const time = clockTime(message.at);
      // An agent's status about itself belongs to no conversation.
      const conversation = message.conversation === null ? '--------' : message.conversation.slice(0, 8);
      if (message.kind === 'status')
        return `${time} [${conversation}] status ${message.from}: ${indent(message.text)}\n`;
      const to = message.to ?? 'all agents';
      // A user's message re-sent after a restart says so (agent-persistence R9 (e)).
      const resent = message.redelivered === undefined ? '' : ' (resent from before the restart)';
      // A reply's files: their name, size and sha256 only; a watcher fetches nothing (agent-files R12a).
      const files = (message.files ?? []).map(fileLine).join('');
      return `${time} [${conversation}] ${message.kind} ${message.from} → ${to}${resent}: ${indent(message.text)}\n${files}`;
    }
    case 'agent_joined':
      return `+ ${event.agent} joined the channel\n`;
    case 'agent_left':
      return `- ${event.agent} left the channel: ${event.detail}\n`;
    // A module tool call the daemon makes for an agent, begun and ended (portal-agent-activity R5).
    case 'tool_start':
      return `${clockTime(event.at)} [${event.conversation.slice(0, 8)}] tool ${toolCallWords(event)}${estimateWords(event)}\n`;
    // Its progress (docs/plans/archive/image-generation.md R25).
    case 'tool_progress':
      return `${clockTime(event.at)} [${event.conversation.slice(0, 8)}] tool ${event.handle} → ${event.tool} ${toolProgressWords(event)}\n`;
    case 'tool_done': {
      const ended = toolOutcomeWords(event);
      return `${clockTime(event.at)} [${event.conversation.slice(0, 8)}] tool ${event.handle} → ${event.tool} ${ended}\n`;
    }
    // A call begun says nothing to print: its pieces are the DeltaPrinter's (applications R125).
    case 'model_start':
    case 'model_delta':
    case 'model_done':
      return undefined;
    default: {
      const unknown: never = event;
      throw new Error(`unknown watch event: ${JSON.stringify(unknown)}`);
    }
  }
}

/** The progress line a watch opens with: the channel and its agents, and how this watch is ended (`; Ctrl-C to stop`). */
function watchingLine(event: Extract<WatchEvent, { type: 'watching' }>, howToStop: string): string {
  const agents = event.agents.length === 0 ? 'no agents yet' : `agents: ${event.agents.join(', ')}`;
  return `› watching channel "${event.channel}" (${agents})${howToStop}\n`;
}

/**
 * `--watch`'s printing of one event: the opening line as progress, the models' output to `deltas`, every other event
 * as formatWatchEvent's line on stdout, and an `error` event — the daemon ended the watch, saying why — on stderr.
 * Returns 'failed' for the error, which ends the watch.
 */
export class WatchPrinter {
  constructor(
    private readonly out: Out,
    private readonly deltas: DeltaPrinter,
    private readonly howToStop: string,
  ) {}

  handle(event: WatchEvent): 'failed' | undefined {
    switch (event.type) {
      case 'watching':
        this.out.progress(watchingLine(event, this.howToStop));
        return undefined;
      // A call begun prints nothing: its first piece opens its line (applications R125).
      case 'model_start':
        return undefined;
      case 'model_delta':
        this.deltas.delta(event);
        return undefined;
      case 'model_done':
        this.deltas.done(event);
        return undefined;
      case 'error':
        // The daemon ended the watch, saying why: this watcher fell behind (slow_reader, model-streaming R6).
        this.out.stderr(errorLine(event));
        return 'failed';
      case 'message':
      case 'agent_joined':
      case 'agent_left':
      case 'tool_start':
      case 'tool_progress':
      case 'tool_done': {
        const line = formatWatchEvent(event);
        if (line !== undefined) this.out.stdout(line);
        return undefined;
      }
      default: {
        const unknown: never = event;
        throw new Error(`unknown watch event: ${JSON.stringify(unknown)}`);
      }
    }
  }
}

/** What a view of a channel is told about each watch event (the portal's scene, docs/plans/archive/portal.md R9). */
export interface WatchObserver {
  watching(channel: string, agents: readonly string[]): void;
  message(message: ChannelMessage): void;
  joined(agent: string): void;
  left(agent: string): void;
  delta(event: ModelDeltaEvent): void;
  done(event: ModelDoneEvent): void;
  /** A module tool call begun, and ended (portal-agent-activity R6). */
  toolStarted(event: ToolStartEvent): void;
  /** Its progress, between the two (docs/plans/archive/image-generation.md R25). */
  toolProgress(event: ToolProgressEvent): void;
  toolDone(event: ToolDoneEvent): void;
  error(): void;
}

/** Hands one watch event to an observer's method for its type. */
export function observeWatchEvent(event: WatchEvent, observer: WatchObserver): void {
  switch (event.type) {
    case 'watching': {
      observer.watching(event.channel, event.agents);
      return;
    }
    case 'message': {
      observer.message(event.message);
      return;
    }
    case 'agent_joined': {
      observer.joined(event.agent);
      return;
    }
    case 'agent_left': {
      observer.left(event.agent);
      return;
    }
    // The portal's views draw a call from its pieces; its start tells them nothing more (applications R125).
    case 'model_start':
      return;
    case 'model_delta': {
      observer.delta(event);
      return;
    }
    case 'model_done': {
      observer.done(event);
      return;
    }
    case 'tool_start': {
      observer.toolStarted(event);
      return;
    }
    case 'tool_progress': {
      observer.toolProgress(event);
      return;
    }
    case 'tool_done': {
      observer.toolDone(event);
      return;
    }
    case 'error': {
      observer.error();
      return;
    }
    default: {
      const unknown: never = event;
      throw new Error(`unknown watch event: ${JSON.stringify(unknown)}`);
    }
  }
}

/**
 * A conversation's message as a launch prints it: a reply on stdout; a status, an internal message, as progress — but
 * a harness notice that opens with ⚠ (agent-persistence R6, R9 (d)) on stderr, always.
 */
function printConversationMessage(out: Out, message: ChannelMessage): void {
  if (message.kind === 'status') {
    if (message.from === HARNESS_HANDLE && message.text.startsWith('⚠')) out.stderr(`${message.text}\n`);
    else out.progress(`› ${message.from}: ${indent(message.text)}\n`);
  } else if (message.kind === 'output') {
    out.progress(`› output ${message.from} → ${String(message.to)}:\n`);
    out.stdout(`${message.text}\n`);
  } else {
    out.progress(`› ${message.kind} ${message.from} → ${message.to ?? 'all agents'}: ${indent(message.text)}\n`);
  }
}

/** The line a launch stream that ended or was cut before it finished ends with. */
export const LAUNCH_CLOSED = '✗ the daemon closed the launch before it finished; see its log\n';

/** What a channel's stop prints when no agent is on the channel (docs/plans/archive/portal-demo-stop.md R4). */
export function noAgentOnChannelLine(channel: string): string {
  return `✗ no agent is on channel "${channel}"\n`;
}

/**
 * A channel's stop printing (docs/plans/archive/portal-demo-stop.md R4, R5): the agents being stopped as progress, each agent
 * stopped and each model server stopped on stdout, a failure on stderr. `handle` returns an exit code once the stop is
 * over; `ended` gives it when the stream ends first. The CLI's `--stop channel=` and the portal's Stop demo share it.
 */
export class ChannelStopPrinter {
  constructor(
    private readonly out: Out,
    private readonly channel: string,
  ) {}

  handle(event: ChannelStopEvent): number | undefined {
    switch (event.type) {
      case 'stopping':
        this.out.progress(
          `› stopping ${event.handles.length === 0 ? 'the launches' : event.handles.join(', ')} on channel ${event.channel}\n`,
        );
        return undefined;
      case 'agent_stopped':
        this.out.stdout(`stopped ${event.handle}\n`);
        return undefined;
      case 'model_server_stopped':
        this.out.stdout(`stopped the model server for ${event.model}\n`);
        return undefined;
      case 'stopped':
        return EXIT.ok;
      case 'error':
        this.out.stderr(`✗ ${event.detail}\n`);
        return EXIT.failed;
    }
  }

  ended(): number {
    this.out.stderr(`✗ the daemon closed the stop of channel ${this.channel} before it was done\n`);
    return EXIT.failed;
  }
}

/**
 * A launch's printing (collaborating-agents R5, agent-persistence R9 (h), (i)): each phase and announcement as
 * progress, each new handle on stdout, re-sent conversations followed when `follow`. `handle` returns an exit code once
 * the launch is over; `ended` gives it when the stream ends first.
 */
export class LaunchPrinter {
  private launched = false;

  constructor(
    private readonly out: Out,
    private readonly deltas: DeltaPrinter,
    private readonly props: { readonly team: boolean; readonly follow: boolean },
  ) {}

  handle(event: LaunchEvent): number | undefined {
    const { out } = this;
    const { team, follow } = this.props;
    switch (event.type) {
      case 'phase':
        printPhase(out, event);
        return undefined;
      case 'announced':
        out.progress(`› ${event.message.from}: ${event.message.text}\n`);
        if (event.resumed !== undefined)
          out.progress(`› ${event.message.from} resumed from state saved ${event.resumed.savedAt}\n`);
        return undefined;
      case 'member':
        if (!team) throw new Error(`a recipe's launch streamed a team's event: ${JSON.stringify(event)}`);
        out.progress(`› member ${event.name} (recipe ${event.recipe})\n`);
        return undefined;
      case 'launched':
        // A cloud-granted agent onto a space holding files (agent-files R7): said always.
        if (event.exposesFiles === true) out.stderr(cloudWarning(event.agent.handle, event.agent.channel));
        out.stdout(`${event.agent.handle}\n`);
        if (team) return undefined;
        if (!follow) return EXIT.ok;
        this.launched = true;
        return undefined;
      case 'team_launched':
        if (!team) throw new Error(`a recipe's launch streamed a team's event: ${JSON.stringify(event)}`);
        if (!follow) return EXIT.ok;
        this.launched = true;
        return undefined;
      case 'resending':
        // The owner's answer to resume-reply-where: always, once per re-sent message, with its own time.
        out.stderr(`› resuming your message from ${event.savedAt}\n`);
        return undefined;
      case 'message':
        printConversationMessage(out, event.message);
        return undefined;
      case 'status':
      case 'settled':
        return undefined;
      case 'agent_left':
        out.progress(`› ${event.agent} left the channel: ${event.detail}\n`);
        return undefined;
      case 'model_delta':
        this.deltas.delta(event);
        return undefined;
      case 'model_done':
        this.deltas.done(event);
        return undefined;
      case 'error':
        out.stderr(errorLine(event));
        return EXIT.failed;
      default: {
        const unknown: never = event;
        throw new Error(`unknown launch event: ${JSON.stringify(unknown)}`);
      }
    }
  }

  /** The stream ended: the exit code, after saying why when the launch had not finished. */
  ended(): number {
    this.deltas.end();
    if (this.launched) return EXIT.ok;
    this.out.stderr(LAUNCH_CLOSED);
    return EXIT.failed;
  }
}

/** A file space's usage, its own ceilings and the cloud-granted agents its files may reach, from `space_ready`. */
export interface SpaceReady {
  readonly bytes: number;
  readonly entries: number;
  readonly cloudAgents: readonly string[];
  /** What the space may hold (docs/plans/archive/film-crew.md R32): the defaults from a daemon that sends none. */
  readonly bounds: Pick<SpaceBounds, 'bytes' | 'entries'>;
}

/**
 * One event of `POST /v1/channel/space` (agent-files R3a): a phase as progress; `space_ready`'s usage; an error on
 * stderr ('failed'). Undefined while the space is not yet ready.
 */
export function spaceEvent(out: Out, event: SpaceEvent): SpaceReady | 'failed' | undefined {
  // One `result`, assigned per case, and the one `return` at the end — not a `return` of a different literal shape
  // (object, string, undefined) in each branch (sonarjs/function-return-type).
  let result: SpaceReady | 'failed' | undefined;
  switch (event.type) {
    case 'phase':
      printPhase(out, event);
      break;
    case 'space_ready':
      result = {
        bytes: event.bytes,
        entries: event.entries,
        cloudAgents: event.cloudAgents,
        bounds: event.bounds ?? DEFAULT_SPACE_BOUNDS,
      };
      break;
    case 'error':
      out.stderr(errorLine(event));
      result = 'failed';
      break;
    default: {
      const unknown: never = event;
      throw new Error(`unknown space event: ${JSON.stringify(unknown)}`);
    }
  }
  return result;
}

/** The line a space stream that ended before `space_ready` ends with. */
export const SPACE_CLOSED = "✗ the daemon closed the file space's stream before it was ready; see its log\n";

/** R7's warning, before any file is uploaded and when a cloud-granted agent comes onto a space holding files. */
export function cloudWarning(agent: string, channel: string): string {
  return `⚠ ${agent} is cloud-granted: files on channel ${channel} may leave this machine\n`;
}

/** One returned file's metadata, as a watcher prints it (R12a: a watcher fetches nothing). */
export function fileLine(file: ReturnedFile): string {
  return `  file ${file.name} (${String(file.size)} bytes, sha256 ${file.sha256})\n`;
}

/** An uploaded file, as --verbose says it (agent-files R8). */
export function attachedLine(shown: string, file: { readonly size: number }): string {
  return `attached ${shown} (${String(file.size)} bytes)\n`;
}

/** The `error` and `reason` of a refusal's body, when it is JSON carrying them; else its first 200 characters. */
export function parseRefusal(text: string): { readonly error?: string; readonly reason?: string } {
  try {
    // JSON null throws here, and so reads as text, as the CLI has always read it.
    const o = JSON.parse(text) as { error?: unknown; reason?: unknown };
    return {
      ...(typeof o.error === 'string' ? { error: o.error } : {}),
      ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
    };
  } catch {
    return { error: text.slice(0, 200) };
  }
}

/**
 * An upload's refusal, as the CLI and the page print it (agent-files R3a; portal R8a):
 * `✗ upload to channel <channel>: <status> <reason>: <error>`, from the answer's status and body.
 */
export function uploadRefusalLine(channel: string, status: number, body: string): string {
  const refusal = parseRefusal(body);
  const separator = refusal.reason === undefined ? '' : ': ';
  const error = refusal.error === undefined ? '' : `${separator}${refusal.error}`;
  return `✗ upload to channel ${channel}: ${String(status)} ${refusal.reason ?? ''}${error}\n`.replace(' \n', '\n');
}

/**
 * The space bound one more file would pass (agent-files R11), by the usage and the bounds `space_ready` reported — the
 * space's own ceilings, which an allowance raises (docs/plans/archive/film-crew.md R32) — and the files already kept for this
 * upload, or undefined when it fits. The upload's folder is one entry beside its files.
 */
export function spaceBoundRule(
  channel: string,
  space: {
    readonly bytes: number;
    readonly entries: number;
    readonly bounds: Pick<SpaceBounds, 'bytes' | 'entries'>;
  },
  kept: { readonly count: number; readonly bytes: number },
  size: number,
): string | undefined {
  const { bounds } = space;
  const entries = space.entries + 1 + kept.count + 1;
  if (entries > bounds.entries)
    return `channel ${channel}'s file space would hold more than ${bounds.entries.toLocaleString('en-US')} entries`;
  if (space.bytes + kept.bytes + size > bounds.bytes)
    return `channel ${channel}'s file space would hold more than ${bounds.bytes.toLocaleString('en-US')} bytes`;
  return undefined;
}

/** The reason of a stream's `error` event, or undefined for any other event: the page reports it (docs/plans/archive/portal.md R6). */
export function errorReasonOf(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const { type, reason } = event as { type?: unknown; reason?: unknown };
  return type === 'error' && typeof reason === 'string' ? reason : undefined;
}

/**
 * A launch's refusal for licences not agreed (docs/plans/archive/licence-agreement.md R3), or undefined for any other event: the
 * one event a launching command or page asks about (R5, R6) instead of printing it.
 */
export function licencesRefusalOf(event: unknown): LicencesNotAgreedEvent | undefined {
  return errorReasonOf(event) === 'licences_not_agreed' ? (event as LicencesNotAgreedEvent) : undefined;
}

/** What makes a checkout's build current: run in the checkout's folder (the `asha` script, the build stamp and this CLI say it). */
export const REBUILD_COMMAND = 'npm install && npm run build';

/** R2's closing sentence: every agreement shown ends with it, at the terminal and in the page's dialog. */
export const AGREEMENT_CLOSING =
  'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.';

/** What the terminal asks after it has shown an agreement (R6). */
export const LICENCES_QUESTION = 'Type yes to agree to these licences and launch: ';

/** An agreement not given — any answer but `yes`, the end of input, or the page's Cancel (R5, R6). */
export const LICENCES_NOT_AGREED_LINE = '✗ licences not agreed: nothing was launched.\n';

/** A refusal met with no terminal to ask at and no `--accept-all-licenses` (R6). */
export const LICENCES_NO_TERMINAL_LINE =
  '✗ licences not agreed: run this at a terminal to agree, or add --accept-all-licenses.\n';

/** What `asha --cloud artifacts on` and `--login` ask the licences for (licence-agreement R11): the agreement's first words. */
export const FILES_NEEDING = 'Switching on file storage';

/** What the terminal asks after showing the agreement for file storage (R6, R11). */
export const LICENCES_QUESTION_FILES = 'Type yes to agree to these licences and switch file storage on: ';

/** An agreement for file storage not given — any answer but `yes`, or the end of input (R6, R11). */
export const LICENCES_NOT_AGREED_FILES_LINE = '✗ licences not agreed: file storage is not switched on.\n';

/** The notice changed, or was agreed elsewhere, between its showing and the yes (R4, R11). */
export const LICENCES_CHANGED_FILES_LINE =
  '✗ the licences changed while they were shown: nothing is changed; run asha --cloud artifacts on again.\n';

/**
 * The name the thumbnail container's notice goes by in an agreement's `notices[].pack` (licence-agreement R11): the
 * harness's own notice, not a pack's, so no pack may be given this id.
 */
export const THUMBNAILER_PACK = 'thumbnailer';

/** Whose a notice is, as the agreement says it: "the image_generation pack's notice", or the thumbnail container's. */
export function noticeOwner(pack: string): string {
  return pack === THUMBNAILER_PACK ? "the thumbnail container's notice" : `the ${pack} pack's notice`;
}

/**
 * An agreement as the terminal shows it (R2, R6): each licence by id with its models and each one's source, then each
 * pack's notice in full, then R2's closing sentence. `needing` is who needs it: a launch, or (R11) file storage.
 */
export function agreementText(lists: AgreementLists, needing = 'Launching this'): string {
  return `${needing} needs your agreement to these model licences and pack notices:\n${agreementItems(lists)}${AGREEMENT_CLOSING}\n`;
}

/** An agreement's items as the terminal shows them: each licence with its models and sources, then each notice in full. */
function agreementItems(lists: AgreementLists): string {
  const licences = lists.licences.map((l) => {
    const models = l.models.map((m) => `    ${m.id}: ${m.source}\n`).join('');
    return `  ${l.id}\n${models}`;
  });
  const notices = lists.notices.map((n) => `  ${noticeOwner(n.pack)}:\n    ${indent(n.text)}\n`);
  return [...licences, ...notices].join('');
}

/**
 * What `asha --accept-all-licenses` alone prints once it has saved the yes: the same items an agreement shows, as a
 * record of what was agreed, with R2's closing sentence and where the yes is kept.
 */
export function agreedText(lists: AgreementLists, file: string): string {
  return `✓ agreed (--accept-all-licenses) to these model licences and pack notices:\n${agreementItems(lists)}Saved in ${file}, as a launch's yes is. ${AGREEMENT_CLOSING}\n`;
}

/** What `asha --accept-all-licenses` alone says when the home has agreed to every model licence and pack notice it knows. */
export function nothingToAgreeLine(file: string): string {
  return `✓ nothing to agree to: every model licence and pack notice this home knows is already agreed (${file}).\n`;
}

/** The licences changed, or were agreed elsewhere, between `asha --accept-all-licenses` reading them and saving its yes. */
export const LICENCES_CHANGED_ALL_LINE =
  '✗ the licences changed while they were being agreed: nothing is changed; run asha --accept-all-licenses again.\n';

/** The line a channel stream that ended or was cut ends with. */
export const WATCH_CLOSED = '✗ the daemon closed the channel stream\n';

/**
 * The `✗` line for a route that refused a request before any stream (`the daemon refused the launch: HTTP 400: …`):
 * `what` the CLI's own words for it, `body` the answer's text. The CLI and the page print the same line.
 */
export function daemonRefusedLine(what: string, status: number, body: string): string {
  return `✗ the daemon ${what}: HTTP ${String(status)}: ${body}\n`;
}

/** The `✗` line of a stop the daemon has not finished `ms` after it was asked for (`after` names how: SIGTERM, or the stop). */
export function stillRunningLine(pid: number, ms: number, after: string): string {
  return `✗ daemon pid ${String(pid)} is still running ${String(ms)} ms after ${after}\n`;
}

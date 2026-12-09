// The daemon's host for an application's bundle (docs/plans/applications.md, Version 1, "Contract 1.0"): `LocalHost`
// implements the contract's ApplicationHost over the control API on the page's own origin, with the credential the page
// was handed, through the portal's one client (src/portal/client.ts), so every request is bounded and every failure
// shown to the page as a refusal and reported to the daemon as the portal reports its own. The bundle never sees an
// address, a credential or a version string.

import {
  CONTRACT,
  type AgreementOffer,
  type ApplicationHost,
  type Attached,
  type Capability,
  type Done,
  type FileRef,
  type LaunchStep,
  type MessageEvent,
  type Refusal,
  type RosterMember,
  type RunAgent,
  type RunEvent,
  type RunState,
  type Shown,
} from '../app-kit/contract.js';
import { attachFiles } from '../portal/attach-files.js';
import { PortalFailure, type DaemonClient } from '../portal/client.js';
import { LicencesRefused } from '../portal/licences.js';
import { licencesRefusalOf, noticeOwner, parseRefusal } from '../shared/lines.js';
import {
  Routes,
  type AgreementOffer as DaemonOffer,
  type AppHistoryMessage,
  type AppRunEvent,
  type AppRunState,
  type ChannelMessage,
  type ChannelStopEvent,
  type ConversationEvent,
  type LicencesRequest,
  type WatchEvent,
} from '../shared/protocol.js';

/** How long the watch waits after its stream ends before it reads the history again and reopens it. */
export const WATCH_RETRY_MS = 2_000;

/** The statuses the routes answer as data rather than as a failure. */
const OK = 200;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;

/** What LocalHost reaches the daemon and the page with. */
export interface LocalHostProps {
  readonly client: DaemonClient;
  /** The application's slug. */
  readonly app: string;
  /** The person's user id, from the address `asha --app` opened. */
  readonly user: string;
  /** The capabilities `GET /v1/apps` states, those of contract 1.0 alone. */
  readonly capabilities: readonly Capability[];
  /** Makes a returned file's bytes an address for an `<img>`. */
  readonly objectUrl: (blob: Blob) => string;
  /** Saves bytes to the person's computer under `name`: the page's own download (R112). */
  readonly saveBlob: (blob: Blob, name: string) => void;
  /** The page's timer, for the watch's retry. */
  readonly setTimeout: (handler: () => void, ms: number) => unknown;
}

function refused(reason: Exclude<Refusal['reason'], 'licences'>, detail: string): Refusal {
  return { ok: false, reason, detail };
}

/** The daemon's run as contract 1.0 gives it: the same fields, copied so nothing else of the daemon's leaks through. */
function runStateOf(run: AppRunState): RunState {
  return {
    app: run.app,
    team: run.team,
    channel: run.channel,
    up: run.up,
    roster: run.roster.map((m): RosterMember => ({ member: m.member, entry: m.entry, model: m.model })),
    tools: run.tools.map((t) => ({ module: t.module, tool: t.tool, model: t.model, rungs: [...t.rungs] })),
    agents: run.agents.map((a): RunAgent => ({ handle: a.handle, member: a.member })),
  };
}

/** `text` with its first letter in capitals, as the portal's dialog heads a notice. */
function capitalised(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

/** The daemon's licence agreement as text for the page; the daemon's own object kept as the token `agree` returns. */
function offerOf(agreement: DaemonOffer): AgreementOffer {
  return {
    licences: agreement.licences.map((l) => ({
      title: l.id,
      text: l.models.map((m) => `${m.id}: ${m.source}`).join('\n'),
    })),
    notices: agreement.notices.map((n) => ({ title: capitalised(noticeOwner(n.pack)), text: n.text })),
    token: agreement,
  };
}

/** A message of the history, or of the live stream, as contract 1.0's; undefined for a presence message. */
function messageOf(
  message: AppHistoryMessage | ChannelMessage,
  user: string | null,
  asks: boolean,
  history: boolean,
): MessageEvent | undefined {
  if (message.conversation === null || user === null) return undefined;
  const files = 'files' in message && message.files !== undefined ? message.files : [];
  return {
    type: 'message',
    id: message.id,
    from: message.from,
    to: message.to ?? 'everyone',
    kind: message.kind,
    text: message.text,
    at: message.at,
    conversation: message.conversation,
    user,
    asks,
    files: files.map((f) => ({ name: f.name, size: f.size, sha256: f.sha256, id: f.id })),
    history,
  };
}

/** A history message as contract 1.0's, marked replayed. */
function historyEvent(message: AppHistoryMessage): MessageEvent | undefined {
  return messageOf(message, message.user, message.asks, true);
}

/** One live event of `GET /v1/channel` as contract 1.0's; undefined for `watching` and a presence message. */
function watchEventOf(event: WatchEvent): RunEvent | undefined {
  switch (event.type) {
    case 'watching':
      return undefined;
    case 'message':
      return event.message.conversation === null
        ? undefined
        : messageOf(event.message, event.message.user, event.message.asks === true, false);
    case 'agent_joined':
      return { type: 'agent_joined', agent: event.agent };
    case 'agent_left':
      return { type: 'agent_left', agent: event.agent, detail: event.detail };
    case 'model_start':
      // image-generation R45: the model the server named, which the stage draws the call to.
      return { type: 'model_start', handle: event.handle, call: event.call, model: event.model };
    case 'model_delta':
      return { type: 'model_delta', handle: event.handle, call: event.call, part: event.part };
    case 'model_done':
      return { type: 'model_done', handle: event.handle, call: event.call, outcome: event.outcome, model: event.model };
    case 'tool_start':
      return {
        type: 'tool_start',
        handle: event.handle,
        call: event.call,
        module: event.module,
        tool: event.tool,
        summary: event.summary,
        at: event.at,
        ...(event.rung === undefined ? {} : { rung: event.rung }),
      };
    case 'tool_progress':
      return {
        type: 'tool_progress',
        handle: event.handle,
        call: event.call,
        step: event.step,
        total: event.total,
        at: event.at,
      };
    case 'tool_done':
      return { type: 'tool_done', handle: event.handle, call: event.call, at: event.at, outcome: event.outcome };
    case 'error':
      return { type: 'error', reason: event.reason, detail: event.detail };
  }
}

/** A launch's events folded: the steps given to `progress`, and its end once it has one. */
class LaunchReader {
  private member: string | undefined;
  end: Done<{ readonly run: RunState }> | undefined;

  constructor(private readonly progress: ((step: LaunchStep) => void) | undefined) {}

  /** True once the launch has ended. */
  read(event: AppRunEvent): boolean {
    const licences = licencesRefusalOf(event);
    if (licences !== undefined) {
      this.end = { ok: false, reason: 'licences', detail: licences.detail, offer: offerOf(licences.agreement) };
      return true;
    }
    if (event.type === 'member') this.member = event.name;
    if (event.type === 'phase') return this.phase(event.phase);
    if (event.type === 'run') this.end = { ok: true, run: runStateOf(event.run) };
    if (event.type === 'error')
      this.end = event.reason === 'partly_up' ? refused('partly-up', event.detail) : refused('failed', event.detail);
    return this.end !== undefined;
  }

  private phase(phase: string): boolean {
    // A team's launch names each member before its phases (streamTeamLaunch); a phase before any is a broken stream.
    if (this.member === undefined) {
      this.end = refused('failed', `the launch gave the phase ${phase} before naming a member`);
      return true;
    }
    this.progress?.({ member: this.member, phase });
    return false;
  }
}

/** What a run on a channel other than the application's own is refused with. */
export const OTHER_CHANNEL = 'the server named another channel';

/**
 * A run is the application's only on its own channel, `app-<slug>` (R87): one the server names on any other is
 * refused, so the page never watches, says to or stops a channel that is not its own.
 */
function onOwnChannel<T extends { readonly run: RunState }>(app: string, done: Done<T>): Done<T> {
  return done.ok && done.run.channel !== `app-${app}` ? refused('refused', OTHER_CHANNEL) : done;
}

export class LocalHost implements ApplicationHost {
  readonly contract = { major: CONTRACT.major, minor: CONTRACT.minor };
  readonly capabilities: readonly Capability[];
  readonly place = 'local';
  /** No largest file (2026-12-07): the daemon takes an upload of any size its VM's disk can hold. */
  readonly attachMaxBytes = Number.POSITIVE_INFINITY;
  readonly user: string;

  constructor(private readonly props: LocalHostProps) {
    this.capabilities = [...props.capabilities];
    this.user = props.user;
  }

  /** A failure a request met, reported to the daemon when the portal would report it, as the page's refusal. */
  private async failed(error: unknown): Promise<Refusal> {
    if (!(error instanceof PortalFailure)) throw error;
    if (error.kind === 'report' && error.reason !== undefined && error.detail !== undefined)
      await this.props.client.report(error.reason, error.detail);
    return refused(error.reason === 'timeout' ? 'timeout' : 'failed', error.line.trim());
  }

  /** The capability's refusal when this host does not have it. */
  private lacks(capability: Capability): Refusal | undefined {
    return this.capabilities.includes(capability)
      ? undefined
      : refused('no-capability', `this server does not offer ${capability}`);
  }

  /** The run and its history from `GET /v1/apps/run`, or its refusal. */
  private async read(): Promise<Done<{ readonly run: RunState; readonly history: readonly AppHistoryMessage[] }>> {
    try {
      const answer = await this.props.client.getRun(this.props.app);
      if (answer.status !== OK || !('run' in answer.body)) {
        const body = answer.body as { readonly error: string };
        return refused('refused', body.error);
      }
      return onOwnChannel(this.props.app, {
        ok: true,
        run: runStateOf(answer.body.run),
        history: answer.body.history,
      });
    } catch (error) {
      return this.failed(error);
    }
  }

  async run(): Promise<Done<{ readonly run: RunState }>> {
    const read = await this.read();
    return read.ok ? { ok: true, run: read.run } : read;
  }

  async launch(progress?: (step: LaunchStep) => void): Promise<Done<{ readonly run: RunState }>> {
    const lacking = this.lacks('run.launch');
    if (lacking !== undefined) return lacking;
    const reader = new LaunchReader(progress);
    try {
      const outcome = await this.props.client.postRun(this.props.app, (event) => reader.read(event));
      if (typeof outcome === 'object') return refused('refused', parseRefusal(outcome.text).error ?? outcome.text);
      return onOwnChannel(
        this.props.app,
        reader.end ?? refused('failed', 'the launch stream ended before the team was up'),
      );
    } catch (error) {
      return this.failed(error);
    }
  }

  async agree(offer: AgreementOffer): Promise<Done<object>> {
    const lacking = this.lacks('licences.agree');
    if (lacking !== undefined) return lacking;
    const body: LicencesRequest = { how: 'portal', agreement: offer.token as DaemonOffer };
    try {
      const answer = await this.props.client.json<{ readonly error?: string }>('POST', Routes.licences, body, [
        OK,
        CONFLICT,
      ]);
      if (answer.status === OK) return { ok: true };
      return refused('refused', answer.body.error ?? 'the agreement was refused');
    } catch (error) {
      return this.failed(error);
    }
  }

  watch(listener: (event: RunEvent) => void): () => void {
    const controller = new AbortController();
    void this.watchOnce(listener, controller.signal);
    return () => {
      controller.abort();
    };
  }

  /**
   * One round of the watch: the live stream opened first and held, the history read and given, each marked, then the
   * held events whose message the history did not hold, then live ones. When the stream ends it says `gap` and, after
   * WATCH_RETRY_MS, starts again; a failure the page cannot mend (a refused credential, a stopping daemon) ends it with
   * an `error`.
   */
  private async watchOnce(listener: (event: RunEvent) => void, signal: AbortSignal): Promise<void> {
    const held: RunEvent[] = [];
    // A property, not a `let`: set once the history is given, read by the stream's handler before and after.
    const seen: { replayed: Set<string> | undefined } = { replayed: undefined };
    const give = (event: RunEvent): void => {
      if (seen.replayed === undefined) held.push(event);
      else if (!(event.type === 'message' && seen.replayed.has(event.id))) listener(event);
    };
    const query = new URLSearchParams({ name: `app-${this.props.app}` }).toString();
    const live = this.props.client.stream(
      `${Routes.channel}?${query}`,
      { method: 'GET' },
      (raw) => {
        const event = watchEventOf(raw as WatchEvent);
        if (event !== undefined) give(event);
        return false;
      },
      signal,
    );
    const read = await this.read();
    if (signal.aborted) return;
    if (!read.ok) {
      listener({ type: 'error', reason: read.reason, detail: read.detail });
      return;
    }
    const history = read.history.map(historyEvent).filter((e): e is MessageEvent => e !== undefined);
    history.forEach(listener);
    seen.replayed = new Set(history.map((e) => e.id));
    held.forEach(give);
    await this.followed(live, listener, signal);
  }

  /** The end of the watch's live stream: aborted, ended (a gap and a retry), or failed. */
  private async followed(
    live: ReturnType<DaemonClient['stream']>,
    listener: (event: RunEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    let outcome: Awaited<typeof live>;
    try {
      outcome = await live;
    } catch (error) {
      const failure = await this.failed(error);
      if (signal.aborted) return;
      if (error instanceof PortalFailure && error.kind !== 'report') {
        listener({ type: 'error', reason: failure.reason, detail: failure.detail });
        return;
      }
      outcome = 'ended';
    }
    if (outcome === 'aborted' || signal.aborted) return;
    listener({ type: 'gap' });
    this.props.setTimeout(() => {
      if (!signal.aborted) void this.watchOnce(listener, signal);
    }, WATCH_RETRY_MS);
  }

  async say(text: string, attached?: Attached): Promise<Done<object>> {
    const lacking = this.lacks('channels.say');
    if (lacking !== undefined) return lacking;
    const read = await this.read();
    if (!read.ok) return read;
    const entry = read.run.roster.find((m) => m.entry);
    const agent = read.run.agents.find((a) => a.member === entry?.member);
    if (agent === undefined) return refused('refused', `the team's entry is not online on ${read.run.channel}`);
    // A property, not two `let`s: set by the stream's handler, read once it ends.
    const said: { posted: boolean; failure: Refusal | undefined } = { posted: false, failure: undefined };
    try {
      const outcome = await this.props.client.stream(
        Routes.conversations,
        {
          method: 'POST',
          body: {
            channel: read.run.channel,
            user: this.user,
            to: agent.handle,
            message: text,
            ...(attached === undefined ? {} : { attachments: attached.upload }),
          },
        },
        (raw) => {
          const event = raw as ConversationEvent;
          if (event.type === 'posted') said.posted = true;
          if (event.type === 'error') said.failure = refused('failed', event.detail);
          return said.posted || said.failure !== undefined;
        },
        undefined,
        [BAD_REQUEST, CONFLICT],
      );
      if (typeof outcome === 'object') return refused('refused', parseRefusal(outcome.text).error ?? outcome.text);
    } catch (error) {
      return this.failed(error);
    }
    if (said.failure !== undefined) return said.failure;
    return said.posted ? { ok: true } : refused('failed', 'the message stream ended before the message was posted');
  }

  async stop(): Promise<Done<object>> {
    const lacking = this.lacks('channels.say');
    if (lacking !== undefined) return lacking;
    let end: Done<object> | undefined;
    try {
      const outcome = await this.props.client.stream(
        Routes.channelStop,
        { method: 'POST', body: { channel: `app-${this.props.app}`, source: 'portal' } },
        (raw) => {
          const event = raw as ChannelStopEvent;
          if (event.type === 'stopped') end = { ok: true };
          if (event.type === 'error') end = refused('failed', event.detail);
          return end !== undefined;
        },
        undefined,
        [NOT_FOUND],
      );
      // Nothing on the channel to stop (the route's 404): the team is down, which is what was asked.
      if (typeof outcome === 'object') return { ok: true };
    } catch (error) {
      return this.failed(error);
    }
    return end ?? refused('failed', 'the stop stream ended before the team was stopped');
  }

  /**
   * `files.attach` (R79): the channel's space, then one upload. `progress` is told 0 of the total at the start and the
   * whole once the daemon answers: a page's fetch cannot report how much of a request body has left, so nothing between
   * is known here. `signal` ends the space's stream or the upload, and the attach resolves `cancelled`.
   */
  async attach(
    file: Blob,
    name: string,
    progress?: (sent: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<Done<{ readonly attached: Attached }>> {
    const lacking = this.lacks('files.attach');
    if (lacking !== undefined) return lacking;
    const cancelled = refused('refused', 'cancelled');
    // Read through a call: the type checker would otherwise keep the first check's narrowing past the awaits.
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) return cancelled;
    const lines: string[] = [];
    const keep = (line: string): void => {
      lines.push(line.trim());
    };
    progress?.(0, file.size);
    try {
      const upload = await attachFiles({
        client: this.props.client,
        request: { channel: `app-${this.props.app}`, user: this.user, message: name },
        files: [new File([file], name)],
        out: { stdout: keep, stderr: keep, progress: () => undefined },
        ...(signal === undefined ? {} : { signal }),
      });
      if (aborted()) return cancelled;
      if (upload instanceof LicencesRefused)
        return {
          ok: false,
          reason: 'licences',
          detail: upload.refusal.detail,
          offer: offerOf(upload.refusal.agreement),
        };
      if (upload === 'failed') return refused('refused', lines.join(' ') || 'the file was refused');
      progress?.(file.size, file.size);
      return { ok: true, attached: { upload, name } };
    } catch (error) {
      if (aborted()) return cancelled;
      return this.failed(error);
    }
  }

  async show(image: HTMLImageElement, file: FileRef): Promise<Shown> {
    if (!this.capabilities.includes('files.view')) return 'gone';
    // A file the local server returned always carries its id; one without it is not this server's.
    if (file.id === undefined) return 'gone';
    try {
      const answer = await this.props.client.download({ id: file.id, size: file.size, sha256: file.sha256 });
      if (!answer.ok) {
        if (answer.report !== undefined) await this.props.client.report(answer.report.reason, answer.report.detail);
        return 'gone';
      }
      image.src = this.props.objectUrl(answer.blob);
      return 'shown';
    } catch (error) {
      await this.failed(error);
      return 'gone';
    }
  }

  /** Contract 1.1's `save` (R112): the file from the daemon's file route, checked as `show`'s is, saved by its name. */
  async save(file: FileRef): Promise<Done<object>> {
    const lacking = this.lacks('files.view');
    if (lacking !== undefined) return lacking;
    if (file.id === undefined) return refused('refused', 'the file is not this server’s');
    try {
      const answer = await this.props.client.download({ id: file.id, size: file.size, sha256: file.sha256 });
      if (!answer.ok) {
        if (answer.report !== undefined) await this.props.client.report(answer.report.reason, answer.report.detail);
        return refused('refused', 'the server no longer has this file');
      }
      this.props.saveBlob(answer.blob, file.name);
      return { ok: true };
    } catch (error) {
      return this.failed(error);
    }
  }
}

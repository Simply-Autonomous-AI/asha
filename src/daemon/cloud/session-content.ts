// What the daemon writes under an application's session key, built in one place (chat part 2, task T7a; R103, R116, R122,
// R127). A page reading over the network may share its server with another person, so a field written here
// that should not be shows one person another's words, or a secret. Every builder therefore copies each field it writes
// by name, from the kinds it names, and nothing else leaves: an event kind or a field the daemon adds tomorrow is not
// written until a builder names it, and an event of a kind no builder names is counted and not written.
//
// - `watched`: each event of `GET /v1/channel`, by the relay's own builders ({@link relayMessage}, {@link relayEvent}) with
//   the conversation's `thread` carried, and a model's text pieces through one {@link PieceRedactor};
// - `history`, `prompt`, `run`: the answer of `GET /v1/apps/run`;
// - `launch`, `said`: the streams of `POST /v1/apps/run` and `POST /v1/conversations`.
//
// No `detail` of the daemon's own words leaves, for the owner's page either (R135): they hold a failed start's log tail,
// host paths and other people's words, and `clean` takes out secrets and nothing else. A `phase` carries none, and an
// `error`, a `not_sent`, a held prompt's `detail` and an `agent_left` are each one fixed sentence from a table keyed by the
// reason, which says what happened and what to do; the daemon's words stay in the server's own log, where they are.
//
// One instance belongs to one stream: the redactor holds back the end of each model call's text until the call ends, and
// that state is the stream's alone, so two streams, and two calls in one stream, never mix (R29). Nothing here decides
// whose an event is: `watchedBy` does, before the event is given to `watched`.

import {
  type AgreementOffer,
  type AppHistoryMessage,
  type AppPrompt,
  type AppRunEvent,
  type AppRunState,
  type ChannelMessage,
  type ConversationErrorReason,
  type MessageKind,
  type ModelDeltaEvent,
  type NotSent,
  type ReturnedFile,
  type StartedConversationEvent,
  type WatchEvent,
} from '../../shared/protocol.js';
import {
  PieceRedactor,
  relayEvent,
  relayMessage,
  sendLabel,
  type Clean,
  type ContentOptions,
  type Piece,
} from './channel-content.js';

/** What a session key's builders ask of the relay's: the conversation's `thread` carried. */
const WITH_THREAD: ContentOptions = { thread: true };

/** A stream is of one channel, and the redactor holds a piece's text by its call and part: no piece is ever batched here. */
const NO_CHANNEL = '';

/** A file of a message as a session key is told it: its name, size and hash, never its id or its path (R15). */
type SessionFile = Pick<ReturnedFile, 'name' | 'size' | 'sha256'>;

/** A message of an application's history as a session key is given it: {@link AppHistoryMessage}, with no file id. */
export interface SessionHistoryMessage extends Omit<AppHistoryMessage, 'files'> {
  readonly files: readonly SessionFile[];
}

/**
 * One event of the send's stream as a session key is given it: `posted` is its message's id, conversation and thread
 * alone, with no one working; the rest are `start`'s launch event, and `not_sent` and `error` with a fixed sentence for
 * their `detail`.
 */
export type SaidEvent =
  | { readonly type: 'start'; readonly event: AppRunEvent }
  | {
      readonly type: 'posted';
      readonly message: { readonly id: string; readonly conversation: string; readonly thread?: string };
      readonly working: readonly string[];
    }
  | { readonly type: 'not_sent'; readonly reason: NotSent; readonly detail: string }
  | {
      readonly type: 'error';
      readonly reason: ConversationErrorReason | 'licences_not_agreed';
      readonly detail: string;
    };

type Fields = Readonly<Record<string, unknown>>;

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text a message the relay's builder made holds in `name`: the builder's own guarantee, a defect when it fails. */
function textOf(fields: Fields, name: string): string {
  const value = fields[name];
  if (typeof value !== 'string') throw new Error(`a relayed message holds no text in ${name}`);
  return value;
}

/** The number a file the relay's builder made holds in `size`: its guarantee too. */
function sizeOf(fields: Fields): number {
  const value = fields['size'];
  if (typeof value !== 'number') throw new Error('a relayed file holds no number in size');
  return value;
}

/** The files of a message the relay's builder made, each as its name, size and hash alone. */
function filesOf(value: unknown): SessionFile[] {
  return (Array.isArray(value) ? (value as unknown[]) : [])
    .filter(isFields)
    .map((each) => ({ name: textOf(each, 'name'), size: sizeOf(each), sha256: textOf(each, 'sha256') }));
}

/** A model's piece as a session key is given it: the text of the reply itself, its call and its agent, and its thread. */
function deltaOf(piece: Piece, thread: string | undefined): object {
  return {
    type: 'model_delta',
    handle: piece.agent,
    call: piece.call,
    part: 'text',
    text: piece.text,
    ...(thread === undefined ? {} : { thread }),
  };
}

/** A licence agreement, whole: its digest is of exactly these lists, so no text of it is cut or changed. */
function agreementOf(offer: AgreementOffer): AgreementOffer {
  return {
    licences: offer.licences.map((licence) => ({
      id: licence.id,
      models: licence.models.map((model) => ({
        id: model.id,
        source: model.source,
        fingerprint: model.fingerprint,
      })),
    })),
    notices: offer.notices.map((notice) => ({ pack: notice.pack, text: notice.text, fingerprint: notice.fingerprint })),
    digest: offer.digest,
  };
}

// What a sentence tells its reader to do, whoever reads: the class does not know whether it is the owner at their own
// page or a person the owner shares the server with, so each sentence is true for both. A reason the reader can act on
// says how, in plain words; the owner alone is named where only the owner can do something.

/** The default: a cause only the server's own log shows, which the owner can read and anyone else asks the owner for. */
const ASK_THE_OWNER = "the owner can find the cause in the server's own log, and anyone else should ask the owner";
const SEND_AGAIN = 'send it again';
const START_AGAIN = 'start it again';
const NEW_CONVERSATION = 'start a new conversation';
const RELOAD = 'reload the page';
const WAIT_FOR_PROMPTS = 'wait until one of your held prompts is sent or an hour has passed';
const STOP_AND_START = 'the owner should stop the team and start it again';
const AGREE = 'agree to it where the page shows it, or ask the owner';
/** A request the application's own page made and the server does not take: its maker can find out why. */
const THE_APPLICATION = "whoever made the application can find out why in the server's own log";

/** One fixed sentence: what happened, then what to do (the owner's log, unless the reader can act on it). */
const sentence = (what: string, action: string = ASK_THE_OWNER): string => `${what}; ${action}.`;

/** Every reason an `error` of a session key's streams carries. */
type ErrorReason = ConversationErrorReason | 'partly_up' | 'stopped' | 'licences_not_agreed';

/** The sentence of each reason an `error` carries: the compiler holds the table whole while the reasons are a closed type. */
const ERROR_SENTENCES: Readonly<Record<ErrorReason, string>> = {
  bad_request: sentence('The application sent a request the server does not accept', THE_APPLICATION),
  unknown_recipe: sentence('A recipe the team needs was not found'),
  unknown_team: sentence('The team was not found'),
  unknown_image: sentence('An image the team needs was not found'),
  prerequisite: sentence('A tool the server needs is missing and could not be installed'),
  container_runtime: sentence('The server could not run its containers'),
  model_fetch: sentence('A model could not be downloaded or checked'),
  model_server: sentence('The model server did not start'),
  engine: sentence('The model engine could not be made ready'),
  image_build: sentence('An agent image could not be built'),
  agent_start: sentence('An agent did not come online in time'),
  unknown_handle: sentence('The application sent a message to an agent that is not on the channel', THE_APPLICATION),
  attachment_failed: sentence('A file could not be given to the agents, so nothing was posted'),
  slow_reader: sentence('The stream was ended because the page read it too slowly', RELOAD),
  pending_full: sentence('An agent has too many unsaved messages, so nothing was posted'),
  identity_in_use: sentence('The agent is already online or is being erased'),
  memory_egress_forbidden: sentence('Saved memory may not be given to a cloud model, so the launch was refused'),
  state_image_mismatch: sentence('Saved state belongs to another image'),
  state_schema_changed: sentence('Saved state is of another schema'),
  persist_mismatch: sentence('The team keeps its state differently from the channel that is running'),
  state_inside_git_tree: sentence("The server's state folder is in a place it may not be"),
  files_space_in_use: sentence("The team's saved files would land on a space that already holds files"),
  module_refused: sentence('A module the team asks for was refused'),
  module_unavailable: sentence('A module the team asks for could not be made ready'),
  insufficient_resources: sentence('There is not enough free memory to start'),
  budget_exceeded: sentence('The conversation reached its limit', NEW_CONVERSATION),
  restart_limit: sentence('An agent working on the conversation stopped too often'),
  unknown_topic: sentence(
    'The application sent a message about a topic that no agent on the channel takes, so nothing was posted',
    THE_APPLICATION,
  ),
  not_awaiting: sentence(
    'The application sent an answer to a conversation that is not waiting for one, so nothing was posted',
    THE_APPLICATION,
  ),
  api_invalid: sentence("The application's agent does not describe its API as it must"),
  api_version: sentence(
    "The application's agent describes its API in another major version than the application names",
  ),
  internal: sentence('The server failed unexpectedly'),
  partly_up: sentence('Only part of the team is running, so nothing was started', STOP_AND_START),
  stopped: sentence('The start was stopped', START_AGAIN),
  licences_not_agreed: sentence('A licence or notice has not been agreed to', AGREE),
};

/** The sentence of each reason a prompt was not sent. */
const NOT_SENT_SENTENCES: Readonly<Record<NotSent, string>> = {
  switch_off: sentence("The website's switch is off, so the prompt was not sent"),
  licences: sentence('A licence or notice has not been agreed to, so the prompt was not sent', AGREE),
  module_off: sentence('A module the team needs is refused or not ready, so the prompt was not sent'),
  no_memory: sentence('There is not enough free memory to start the team, so the prompt was not sent'),
  too_many: sentence('Too many prompts are already held, so the prompt was not sent', WAIT_FOR_PROMPTS),
  partly_up: sentence('Only part of the team is running, so the prompt was not sent', STOP_AND_START),
  stopped: sentence('The start was stopped, so the prompt was not sent', SEND_AGAIN),
  timeout: sentence('The start took too long, so the prompt was not sent', SEND_AGAIN),
  failed: sentence('The start failed, so the prompt was not sent'),
};

/** The sentence of a reason that no table here knows: one the daemon adds tomorrow, or none at all. */
const UNKNOWN_SENTENCE = sentence('The server reported a failure that is not described here');

/** The sentence of an agent that left the channel, whatever its detail said. */
const AGENT_LEFT_SENTENCE = sentence('An agent left the channel');

/**
 * `reason` and its sentence from `table`: the reason itself when the table has it as an entry of its own, and, when it has
 * none (a reason the daemon adds tomorrow, one that is no word, one named like an object property), `fallback` and the
 * sentence for a reason no table knows, so the page's own lookup of a reason always finds one.
 */
function reasoned<R extends string>(
  table: Readonly<Record<string, string>>,
  reason: R | undefined,
  fallback: R,
): { readonly reason: R; readonly detail: string } {
  const known = typeof reason === 'string' && Object.hasOwn(table, reason) ? table[reason] : undefined;
  return reason === undefined || known === undefined
    ? { reason: fallback, detail: UNKNOWN_SENTENCE }
    : { reason, detail: known };
}

/** What one stream's writer does with each kind of event it is given: every kind of the type is here, or the build fails. */
type Writer<E extends { readonly type: string }, W> = {
  readonly [K in E['type']]: (event: Extract<E, { readonly type: K }>) => W;
};

export class SessionContent {
  private readonly pieces: PieceRedactor;
  private refusals = 0;

  /**
   * `clean` is `cleaner(secrets)`: it redacts and cuts each text; `secrets` is read at each write, for the
   * pieces of a model's text, which are redacted across their boundaries.
   */
  constructor(
    private readonly clean: Clean,
    secrets: () => readonly string[],
  ) {
    this.pieces = new PieceRedactor(secrets);
  }

  /**
   * What this instance was given and refused: an event of a kind no builder names, or a message of a shape the channel
   * never writes. Not the events it withholds on purpose (a launch's `announced`, `launched`, `team_launched`; the
   * conversation's own events on the send stream; the channel's `watching` line; a model's reasoning and tool-argument
   * pieces), which a healthy stream holds, so the count is 0 until the daemon gives something this class does not know.
   * It is for the daemon's log and never written to a stream.
   */
  get dropped(): number {
    return this.refusals;
  }

  private refuse(): void {
    this.refusals += 1;
  }

  /** The writer of every kind that is withheld on purpose: it gives nothing, and does not count it. */
  private readonly skip = (): undefined => undefined;

  // ---------------------------------------------------------------- GET /v1/channel

  /** `GET /v1/channel`'s kinds, each with what it writes: a kind that is not here is no kind of the daemon's, and is refused. */
  private readonly watchers: Writer<WatchEvent, object[]> = {
    watching: () => [],
    message: (event) => this.message(event.message),
    model_delta: (event) => this.piece(event),
    model_done: (event) => [...this.ended(event), ...this.built(event)],
    model_start: (event) => this.built(event),
    tool_start: (event) => this.built(event),
    tool_progress: (event) => this.built(event),
    tool_done: (event) => this.built(event),
    agent_joined: (event) => this.built(event),
    // The daemon's words of why an agent left, or of what ended a conversation, are not written (R135).
    agent_left: (event) => [{ type: 'agent_left', agent: event.agent, detail: AGENT_LEFT_SENTENCE }],
    error: (event) => [{ type: 'error', ...this.errorOf(event.reason) }],
  };

  /**
   * The events of `GET /v1/channel` to write for `event`, in order: a message and the call and tool events by the relay's
   * builders with the `thread`; a model's text piece as `{ type: 'model_delta', handle, call, part: 'text', text, thread? }`
   * once it is redacted, its held end written at its call's `model_done`, before it, and dropped with the stream if the
   * call never ends; an `agent_left` and an `error` with a fixed sentence for their `detail`. `watching`, a piece of
   * reasoning or of a tool's arguments, and any other kind are not written.
   */
  watched(event: WatchEvent): object[] {
    // An own property alone: an event whose kind is a name every object has is of no known kind.
    if (!Object.hasOwn(this.watchers, event.type)) {
      this.refuse();
      return [];
    }
    // The table is typed kind by kind; looked up by the event's own kind it is the writer for exactly that event.
    return (this.watchers[event.type] as (each: WatchEvent) => object[])(event);
  }

  private message(message: ChannelMessage): object[] {
    const relayed = relayMessage(message, this.clean, WITH_THREAD);
    if (relayed === undefined) {
      this.refuse();
      return [];
    }
    return [{ type: 'message', message: relayed.message }];
  }

  private built(event: WatchEvent): object[] {
    const relayed = relayEvent(event, this.clean, WITH_THREAD);
    if (relayed === undefined) {
      this.refuse();
      return [];
    }
    return [relayed.event];
  }

  private piece(event: ModelDeltaEvent): object[] {
    if (event.part !== 'text') return [];
    const out = this.pieces.push({
      channel: NO_CHANNEL,
      agent: event.handle,
      conversation: event.conversation,
      call: event.call,
      part: event.part,
      seq: event.seq,
      text: event.text,
    });
    return out === undefined ? [] : [deltaOf(out, sendLabel(event.thread))];
  }

  /** What the call that has ended held back, redacted: the call's own and no other's. */
  private ended(event: Extract<WatchEvent, { type: 'model_done' }>): object[] {
    const thread = sendLabel(event.thread);
    return this.pieces.done(event.call).map((each) => deltaOf(each, thread));
  }

  // ---------------------------------------------------------------- GET /v1/apps/run

  /**
   * A message of the history as a session key is given it, or undefined for a record that is no message of a
   * conversation (a presence announcement belongs to no person, and the page uses none). `record` is a transcript line or
   * the message the run built from it: its text is redacted, its `thread` kept when it is a label, its files given as
   * name, size and hash, and every other field of it, an attachment, a call or an approval among them, is not written.
   */
  history(record: unknown): SessionHistoryMessage | undefined {
    const relayed = relayMessage(record, this.clean, WITH_THREAD);
    if (relayed === undefined || relayed.conversation === null || relayed.user === null) {
      this.refuse();
      return undefined;
    }
    const fields = relayed.message;
    const to = fields['to'];
    const thread = sendLabel(fields['thread']);
    return {
      id: relayed.id,
      from: textOf(fields, 'from'),
      to: typeof to === 'string' ? to : null,
      // relayMessage refused any other kind of message.
      kind: textOf(fields, 'kind') as MessageKind,
      text: textOf(fields, 'text'),
      at: textOf(fields, 'at'),
      conversation: relayed.conversation,
      user: relayed.user,
      ...(thread === undefined ? {} : { thread }),
      asks: relayed.asks,
      files: filesOf(fields['files']),
    };
  }

  /**
   * A prompt of the person's own, held or not sent: its text redacted and cut, its `detail`, when it has one, the fixed
   * sentence of its `reason` and not the daemon's words, every other field copied. A reason no table knows, and the
   * reason of a prompt that has a detail and none, is written as `failed`.
   */
  prompt(prompt: AppPrompt): AppPrompt {
    const thread = sendLabel(prompt.thread);
    const why =
      prompt.reason === undefined && prompt.detail === undefined
        ? undefined
        : reasoned(NOT_SENT_SENTENCES, prompt.reason, 'failed');
    return {
      key: prompt.key,
      ...(thread === undefined ? {} : { thread }),
      text: this.clean(prompt.text),
      ...(prompt.attached === true ? { attached: true as const } : {}),
      state: prompt.state,
      ...(why === undefined ? {} : { reason: why.reason }),
      ...(why === undefined || prompt.detail === undefined ? {} : { detail: why.detail }),
    };
  }

  /** The application's run: the team's own, the same for everyone, copied field by field. */
  run(state: AppRunState): AppRunState {
    return {
      app: state.app,
      team: state.team,
      channel: state.channel,
      up: state.up,
      roster: state.roster.map((member) => ({ member: member.member, entry: member.entry, model: member.model })),
      tools: state.tools.map((tool) => ({
        module: tool.module,
        tool: tool.tool,
        model: tool.model,
        rungs: [...tool.rungs],
      })),
      agents: state.agents.map((agent) => ({ handle: agent.handle, member: agent.member })),
    };
  }

  // ---------------------------------------------------------------- the streams of POST /v1/apps/run and /v1/conversations

  /** The launch stream's kinds: four are written, and every other is a kind a launch streams that no page of a session key needs. */
  private readonly launchers: Writer<AppRunEvent, AppRunEvent | undefined> = {
    member: (event) => ({ type: 'member', name: event.name, recipe: event.recipe }),
    // Its detail is a host's line (a folder, a count of the owner's records, a log's path): the page reads the phase alone.
    phase: (event) => ({ type: 'phase', phase: event.phase, detail: '' }),
    run: (event) => ({ type: 'run', run: this.run(event.run) }),
    error: (event) => this.failure(event),
    announced: this.skip,
    launched: this.skip,
    team_launched: this.skip,
    resending: this.skip,
    message: this.skip,
    status: this.skip,
    agent_left: this.skip,
    model_delta: this.skip,
    model_done: this.skip,
    settled: this.skip,
  };

  /**
   * The event of the launch stream to write for `event`, or undefined: only `member`, `phase` (its `detail` empty), `run`
   * and `error` (its `detail` a fixed sentence), with a licence refusal's agreement. Nothing else a launch streams is
   * written, the conversations it re-sends for any person among it (`resending`, `message`, `model_delta`, `model_done`,
   * `status`, `agent_left`, `settled`) included; an event of a kind it does not know is counted.
   */
  launch(event: AppRunEvent): AppRunEvent | undefined {
    if (!Object.hasOwn(this.launchers, event.type)) {
      this.refuse();
      return undefined;
    }
    return (this.launchers[event.type] as (each: AppRunEvent) => AppRunEvent | undefined)(event);
  }

  /** The `reason` and `detail` of an error of a conversation: the reason's sentence, or `internal` and the unknown one. */
  private errorOf(reason: ConversationErrorReason | undefined): {
    readonly reason: ConversationErrorReason;
    readonly detail: string;
  } {
    return reasoned(ERROR_SENTENCES, reason, 'internal');
  }

  private failure(event: Extract<AppRunEvent, { type: 'error' }>): AppRunEvent {
    // The run's own two reasons, the launch's and the conversation's are three shapes of one kind: each is built where
    // its reason is narrowed.
    if (event.reason === 'licences_not_agreed')
      return {
        type: 'error',
        reason: event.reason,
        detail: ERROR_SENTENCES.licences_not_agreed,
        agreement: agreementOf(event.agreement),
      };
    if (event.reason === 'partly_up' || event.reason === 'stopped')
      return { type: 'error', reason: event.reason, detail: ERROR_SENTENCES[event.reason] };
    return { type: 'error', ...this.errorOf(event.reason) };
  }

  /** The send stream's kinds: four are written, and every other is the conversation's own, which the channel stream carries. */
  private readonly sayers: Writer<StartedConversationEvent, SaidEvent | undefined> = {
    start: (event) => {
      const launched = this.launch(event.event);
      return launched === undefined ? undefined : { type: 'start', event: launched };
    },
    posted: (event) => {
      const thread = sendLabel(event.message.thread);
      return {
        type: 'posted',
        message: {
          id: event.message.id,
          conversation: event.message.conversation,
          ...(thread === undefined ? {} : { thread }),
        },
        working: [],
      };
    },
    not_sent: (event) => ({ type: 'not_sent', ...reasoned(NOT_SENT_SENTENCES, event.reason, 'failed') }),
    error: (event) => ({ type: 'error', ...reasoned(ERROR_SENTENCES, event.reason, 'internal') }),
    phase: this.skip,
    announced: this.skip,
    message: this.skip,
    status: this.skip,
    agent_left: this.skip,
    model_delta: this.skip,
    model_done: this.skip,
    tool_start: this.skip,
    tool_progress: this.skip,
    tool_done: this.skip,
  };

  /**
   * The event of the send's stream to write for `event`, or undefined: `start` with the launch event {@link launch}
   * writes (none, and the start is not written, when it writes none), `posted` as its message's id, conversation and
   * thread, `not_sent` and `error` with a fixed sentence for their `detail`. The conversation's own events are the channel
   * stream's, and are not written here; a kind of the daemon's tomorrow is counted.
   */
  said(event: StartedConversationEvent): SaidEvent | undefined {
    if (!Object.hasOwn(this.sayers, event.type)) {
      this.refuse();
      return undefined;
    }
    return (this.sayers[event.type] as (each: StartedConversationEvent) => SaidEvent | undefined)(event);
  }
}

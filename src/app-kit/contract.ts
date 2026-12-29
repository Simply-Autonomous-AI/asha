// The application contract, version 1.7 (docs/plans/archive/applications.md, Version 1, R61; Version 1.4, R114;
// docs/plans/chat.md, step 9): everything an application's
// bundle may ask of a server, as the `host` object it is handed. Types and constants only: this file imports nothing,
// so it is copied byte for byte into the website repository with each bundle import, and the two hosts (the daemon's
// shell, `src/app-shell/local-host.ts`, and the website's `RelayHost`) implement one interface.
//
// Adding a capability, an event type or an optional field raises `minor`; removing or changing one raises `major`
// (tests/unit/app-kit-contract.test.ts holds the lists to that). 1.1 added the host's optional `save` (R114); 1.2 the
// event `model_start` (R125: a model call begun, with no word of what it writes); 1.3 the optional `model` of
// `model_start` and `model_done` (image-generation R45: the model the call runs on, its id alone); 1.4 the optional
// `reusable` of an upload and the refusal `upload-gone` (R82: one upload sent with several messages); 1.5 the capability
// `api.call` and with it the host's optional `api` (describe, request and stream: a page's calls to its own application's
// API, design 5.6), the optional `failure` of a refusal (design 5.11's form), the optional `text` of `model_delta`, the
// optional `options` of `say` (`thread`, `key`, `start` and, with `start`, `onStart`) and the optional `thread` of a
// message and of the events of a conversation's calls, the optional `notSent` of a refusal of `say` and the optional
// `prompts` of the run (docs/plans/chat.md step 10: a prompt that starts the team); 1.6 the capability `modules.setup`
// and with it the host's optional `modules` (docs/plans/chat.md, "Capabilities": what the team's optional modules make
// possible, described by the server, and the owner's settings and test of one); 1.7 the optional `timeZone` of `say`'s options (docs/plans/chat-vera.md R3: the
// person's IANA zone, for a note of the time; a host that states 1.7 passes it on, and a page sends it to no host that does not).

/** The contract this build of the kit speaks. */
export const CONTRACT = { major: 1, minor: 7 } as const;

/** The first minor of the contract that has `say`'s `timeZone` (1.7), and the longest zone name a host passes on. */
export const TIME_ZONE_MINOR = 7;
export const TIME_ZONE_MAX_CHARS = 64;

/**
 * A send's `thread` and `key` (1.5): each 1 to 64 of `A-Z a-z 0-9 _ -`. The daemon holds the same rule (`SEND_LABEL` in
 * src/shared/protocol.ts, which this file cannot import), and a test holds the two equal. Accepts "week-42" and
 * "send_7"; rejects "week 42", "é", "" and a label of 65 characters.
 */
export const SEND_LABEL = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Why a prompt sent with `start: true` was not sent (1.5, chat step 10): the daemon's `NotSent` in src/shared/protocol.ts,
 * which this file cannot import, and a test holds the two lists equal, in the same order. `switch_off` is declared and
 * given by nothing before the website's switch exists.
 */
export const NOT_SENT = [
  'switch_off',
  'licences',
  'module_off',
  'no_memory',
  'too_many',
  'partly_up',
  'stopped',
  'timeout',
  'failed',
] as const;
export type NotSentReason = (typeof NOT_SENT)[number];

/** Every capability of contract 1.0 and since, sorted by code unit. A host states the ones it has now. */
export const CAPABILITIES = [
  'api.call',
  'channels.say',
  'channels.watch',
  'files.attach',
  'files.view',
  'licences.agree',
  'modules.setup',
  'run.launch',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Every event type a host may give `watch`'s listener (1.2 added `model_start`); any other is counted and skipped. */
export const EVENT_TYPES = [
  'agent_joined',
  'agent_left',
  'error',
  'gap',
  'message',
  'model_delta',
  'model_done',
  'model_start',
  'tool_done',
  'tool_progress',
  'tool_start',
] as const;

/** One member of the application's team, from its `team.json` and recipe. */
export interface RosterMember {
  readonly member: string;
  /** The team's default recipient: exactly one member has it. */
  readonly entry: boolean;
  /** The recipe's chat model id. */
  readonly model: string;
}

/** A pack command the team's recipes grant that runs a model. */
export interface RosterTool {
  readonly module: string;
  readonly tool: string;
  /** Its default rung's id. */
  readonly model: string;
  /** Every rung's id, the default included. */
  readonly rungs: readonly string[];
}

/** An agent online on the run's channel. */
export interface RunAgent {
  readonly handle: string;
  readonly member: string;
}

/**
 * A prompt of the person's that was sent with `start: true` and has not gone out (1.5, chat step 10): `held` while the
 * server holds it for the team to start, `not_sent` with its `reason` and `detail` until its key is sent again or an hour
 * has passed. Only the person's own are ever given.
 */
export interface HeldPrompt {
  readonly key: string;
  readonly thread?: string;
  readonly text: string;
  /** `true` when the prompt had an attachment (R57): the file has to be attached again if it was not sent. */
  readonly attached?: true;
  readonly state: 'held' | 'not_sent';
  readonly reason?: NotSentReason;
  readonly detail?: string;
}

/** The application's run: one channel, named by the server. */
export interface RunState {
  /** The application's slug. */
  readonly app: string;
  readonly team: string;
  readonly channel: string;
  /** Every roster member is online on the channel. */
  readonly up: boolean;
  readonly roster: readonly RosterMember[];
  readonly tools: readonly RosterTool[];
  /** Empty while no agent is online. */
  readonly agents: readonly RunAgent[];
  /**
   * 1.5: the person's own prompts held for the team to start or not sent, as `run()` reads them; absent when the server
   * gives none (the website's, before chat step 14), and never in what `launch` answers.
   */
  readonly prompts?: readonly HeldPrompt[];
}

/** A file an agent returned in a reply. `id` is the local server's id for it, absent on the website. */
export interface FileRef {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly id?: string;
}

/** An uploaded file, to send with a message. */
export interface Attached {
  readonly upload: string;
  readonly name: string;
  /**
   * The host takes this upload with any number of messages while the server keeps it, and refuses one it no longer keeps
   * `upload-gone`. Absent, as from a server older than contract 1.4: with one message only.
   */
  readonly reusable?: true;
}

/** A licence agreement the server offers before a first launch: shown as text, handed back to `agree` unchanged. */
export interface AgreementOffer {
  readonly licences: readonly { readonly title: string; readonly text: string }[];
  readonly notices: readonly { readonly title: string; readonly text: string }[];
  /** The server's own object, opaque to the bundle. */
  readonly token: unknown;
}

/**
 * A failure of the application's API in design 5.11's form (1.5): a `code`, a `message` that names a place and never a
 * value, whether trying again may help, and where the server knows it, how long to wait first.
 */
export interface ApiFailure {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
}

export type Refusal =
  | {
      readonly ok: false;
      readonly reason: 'licences';
      readonly detail: string;
      readonly offer: AgreementOffer;
      /** 1.5: the reason a prompt sent with `start: true` was not sent, when this refusal is that. */
      readonly notSent?: NotSentReason;
    }
  | {
      readonly ok: false;
      /** `upload-gone` (1.4) is `say`'s alone: the server no longer keeps the upload, and the message was not sent. */
      readonly reason: 'no-capability' | 'partly-up' | 'refused' | 'failed' | 'timeout' | 'upload-gone';
      readonly detail: string;
      /**
       * 1.5: the failure behind a refusal of one of `api`'s calls that the server made, or the host's own check of it; and,
       * on any call (`say`, `run`, `launch`, `agree`, `stop`, `save` and the rest), the failure with the code
       * `unauthenticated` of a session that ended (a refused sign-in): that is how a page tells it from a lost answer,
       * and asks to be opened again.
       */
      readonly failure?: ApiFailure;
      /** 1.5: the reason a prompt sent with `start: true` was not sent, when this refusal is that. */
      readonly notSent?: NotSentReason;
    };
export type Done<T> = ({ readonly ok: true } & T) | Refusal;

export interface MessageEvent {
  readonly type: 'message';
  readonly id: string;
  readonly from: string;
  /** A handle, the person's user id, or `everyone`. */
  readonly to: string;
  readonly kind: string;
  readonly text: string;
  /** ISO 8601. */
  readonly at: string;
  readonly conversation: string;
  /** 1.5: the `thread` the page gave the conversation's first message, when it gave one; none otherwise. */
  readonly thread?: string;
  /** The person the conversation belongs to. */
  readonly user: string;
  /** True on a message that asks the person a question. */
  readonly asks: boolean;
  readonly files: readonly FileRef[];
  /** True on a message replayed from the channel's history. */
  readonly history: boolean;
}

export type RunEvent =
  | MessageEvent
  | { readonly type: 'agent_joined'; readonly agent: string }
  | { readonly type: 'agent_left'; readonly agent: string; readonly detail: string }
  /**
   * A model call begun (1.2): its agent and call, before any piece; a host that has none sends only pieces. 1.3: `model`,
   * the id of the model the server called; a host of 1.2 or an older server sends none, and the call is drawn to none.
   */
  | {
      readonly type: 'model_start';
      readonly handle: string;
      readonly call: string;
      readonly model?: string;
      /** 1.5: the `thread` of the conversation the call is in, as `MessageEvent`'s; on every event below that has a call. */
      readonly thread?: string;
    }
  /**
   * A piece of a model call (1.5: `text`): the words of a piece whose `part` is `text`, as the model wrote them. A piece of
   * any other part (its reasoning, the arguments of its tool call) carries no `text`, and neither does one from a server
   * older than 1.5.
   */
  | {
      readonly type: 'model_delta';
      readonly handle: string;
      readonly call: string;
      readonly part: string;
      readonly text?: string;
      readonly thread?: string;
    }
  /** 1.3: `model`, as `model_start`'s. */
  | {
      readonly type: 'model_done';
      readonly handle: string;
      readonly call: string;
      readonly outcome: string;
      readonly model?: string;
      readonly thread?: string;
    }
  | {
      readonly type: 'tool_start';
      readonly handle: string;
      readonly call: string;
      readonly module: string;
      readonly tool: string;
      readonly summary: string;
      readonly at: string;
      /** 1.2: the rung the call runs on, a laddered command's, whole; a host of 1.1 or an older server sends none. */
      readonly rung?: string;
      readonly thread?: string;
    }
  | {
      readonly type: 'tool_progress';
      readonly handle: string;
      readonly call: string;
      readonly step: number;
      readonly total: number;
      readonly at: string;
      readonly thread?: string;
    }
  | {
      readonly type: 'tool_done';
      readonly handle: string;
      readonly call: string;
      readonly at: string;
      readonly outcome: string;
      readonly thread?: string;
    }
  | { readonly type: 'error'; readonly reason: string; readonly detail: string }
  /** Events were lost; the host has asked for the history again and replays it. */
  | { readonly type: 'gap' };

/**
 * `say`'s options (1.5): each optional; a `thread` and a `key` are each held to {@link SEND_LABEL}. With `start: true` a
 * `key` is needed, the team is started when it is not running and the prompt goes to its entry once every member is
 * online (chat step 10); `onStart` is then told each step of that start, in `launch`'s own form.
 */
export interface SayOptions {
  readonly thread?: string;
  readonly key?: string;
  readonly start?: true;
  readonly onStart?: (step: LaunchStep) => void;
  /**
   * 1.7: the person's IANA time zone, as the browser resolves it ("America/Chicago"), at most 64 characters, given only to a
   * host that states contract 1.7 or later. A host passes it on unread and leaves out one that is longer or is not a string;
   * the send goes on either way. It is used for the note of when the message was sent and is never stored or logged.
   */
  readonly timeZone?: string;
}

/** A step of a launch, for the page to show while it waits. */
export interface LaunchStep {
  readonly member: string;
  readonly phase: string;
}

/** What `show` did: the image has its address; it is not stored yet; or it cannot be had. */
export type Shown = 'shown' | 'waiting' | 'gone';

/** One line of an API stream (1.5): an event at its position, or a `reset` at the position the stream goes on from. */
export type ApiStreamEvent =
  { readonly at: string; readonly event: unknown } | { readonly at: string; readonly reset: true };

/**
 * `api.call` (1.5): the page's calls to its own application's API, under `/v1/apps/<slug>/api/`. A host that states the
 * capability for an application with an API has this; a host that does not, has no `api` at all.
 */
export interface ApplicationApi {
  /** The API's document, the daemon's checked copy of what the running team described. */
  describe(): Promise<Done<{ readonly document: unknown }>>;
  /**
   * One call. `path` begins with `/`, and holds neither `..`, an empty segment, a scheme, a `?` nor a `#`: such a path is
   * refused before anything is sent, and a query goes in `query` alone. A body over 32,768 bytes of JSON is refused too.
   * The application's own answer, whatever its status, is a success `{status, body}` (a 401 or a 403 of its own is the
   * application's to read); a failure of the server's is the refusal, with its `failure`. `signal` cancels the call.
   */
  request(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options?: {
      readonly query?: Readonly<Record<string, string>>;
      readonly body?: unknown;
      readonly signal?: AbortSignal;
    },
  ): Promise<Done<{ readonly status: number; readonly body: unknown }>>;
  /**
   * One stream, kept by the host: after a dropped connection, an end with no failure, or a failure that is `retryable`,
   * it connects again with the last position handed to `onEvent` (the first connection with `after`), waiting as the
   * host's `watch` does and at least `retryAfterMs` when the server gives it. A position is handed over only after
   * `onEvent` returned. `onEnd` is called once, with the failure, when it stops for good: a failure that is not
   * retryable, or the page's key ended. Returns the function that closes it; closing it, or aborting `signal`, stops it
   * with no call of `onEnd`.
   */
  stream(
    path: string,
    options: {
      readonly query?: Readonly<Record<string, string>>;
      readonly after?: string;
      readonly signal?: AbortSignal;
    },
    onEvent: (event: ApiStreamEvent) => void,
    onEnd?: (failure: ApiFailure) => void,
  ): () => void;
}

/**
 * A field of a capability's settings (1.6), as the server describes it: a secret, typed into a password field and never
 * given back (`stored` says whether one is held); or a limit, a whole number of the capability's unit (`unit`, `units`)
 * from `min` to `max` in steps of `step`, `value` the server's now. A page draws its form from these alone.
 */
export type CapabilityField =
  | {
      readonly kind: 'secret';
      readonly name: string;
      readonly label: string;
      readonly help: string;
      readonly stored: boolean;
    }
  | {
      readonly kind: 'limit';
      readonly cap: string;
      readonly label: string;
      readonly unit: string;
      readonly units: string;
      readonly min: number;
      readonly max: number;
      readonly step: number;
      readonly default: number;
      readonly value: number;
    };

/**
 * One capability of the application's team (1.6): what an optional module makes possible (Chat's web search), declared
 * by the module and described by the server, so a page draws its pill and its settings with no code of the provider's.
 * `on` is whether it is set up; `restart`, that it is and the team now running started before. Everything after `restart`
 * is the server owner's alone; a person the server is shared with is told the id, the title and the state.
 */
export interface CapabilityState {
  readonly id: string;
  /** The module that provides it, whose tools a page's cards name (`tavily` for `tavily/search`). */
  readonly module: string;
  readonly title: string;
  readonly on: boolean;
  readonly restart: boolean;
  readonly enables?: string;
  /** Why it is off: a secret not stored, not enabled with limits, or the server's meter file does not parse. */
  readonly why?: 'no_key' | 'not_enabled' | 'meter_broken';
  readonly settings?: readonly CapabilityField[];
  /** What one unit of its limits costs at most, in USD. */
  readonly unitUsd?: number;
  /** What it has spent this UTC day and month, in USD. */
  readonly spent?: { readonly day: number; readonly month: number };
  /** Its test, when it has one: the button's words and what one test costs, in words. */
  readonly test?: { readonly label: string; readonly says: string };
}

/** A capability's test (1.6): the lines to show, or why it failed in words that say the fix. */
export type CapabilityTest =
  | { readonly ok: true; readonly lines: readonly string[] }
  | { readonly ok: false; readonly failure: string; readonly detail: string };

/**
 * `modules.setup` (1.6): the capabilities of the application's team. `state` is anyone's; `save` and `test` are the
 * server's owner's (`owner` in `state`'s answer), and a person it is shared with is refused them. `capability` is the
 * module that provides it (`CapabilityState.module`, unique where two provide one capability); `values` names a secret
 * field by its `name` and a limit by its `cap`; a secret goes to the server alone, is stored there, and is never
 * given back by anything. A new provider adds a capability on the server, and nothing to this interface or a page.
 */
export interface ModuleSetupApi {
  state(): Promise<Done<{ readonly owner: boolean; readonly capabilities: readonly CapabilityState[] }>>;
  save(
    capability: string,
    values: Readonly<Record<string, string | number>>,
  ): Promise<Done<{ readonly capability: CapabilityState }>>;
  /** The capability's own test, when it has one: at most one at a time and one every 10 s; it may cost money. */
  test(capability: string): Promise<Done<{ readonly test: CapabilityTest }>>;
}

export interface ApplicationHost {
  readonly contract: { readonly major: number; readonly minor: number };
  readonly capabilities: readonly Capability[];
  readonly place: 'local' | 'website';
  /** The person's user id, as messages to and from them name it. */
  readonly user: string;
  /**
   * The largest file `attach` takes here, in bytes: `Infinity` on both hosts since 2026-12-07 (no size is refused; a
   * host's disk too full is answered as a refusal with its reason). A bundle compares a file's size against it.
   */
  readonly attachMaxBytes: number;
  /** The run as it is now. */
  run(): Promise<Done<{ readonly run: RunState }>>;
  /** `run.launch`: start the team, or find it up. */
  launch(progress?: (step: LaunchStep) => void): Promise<Done<{ readonly run: RunState }>>;
  /** `licences.agree`. */
  agree(offer: AgreementOffer): Promise<Done<object>>;
  /** `channels.watch`: the history first, each marked, then live events. Returns the function that ends it. */
  watch(listener: (event: RunEvent) => void): () => void;
  /**
   * `channels.say`: one message to the team's entry. 1.5 `options`: `thread` is a label of the application's choosing,
   * given back on the conversation's messages and events and with no meaning to the server; `key` makes a repeat of the
   * send harmless (a repeat of a posted message is answered with it, one still being sent joins it, a send that failed is
   * forgotten so the same key may be tried again, and the same key with other text is refused); `start: true` (with a
   * `key`) starts the team when it is not running, holds the prompt on the server until every member is online and posts
   * it then, telling `onStart` each step, and answers once the prompt is posted: a page that leaves meanwhile loses only
   * its answer, and `run()` shows the prompt in `prompts` when it asks again. A prompt that could not be sent is a
   * refusal with `notSent`; one that needs a licence's agreement is `licences`, carrying the agreement as `launch`'s
   * does. A host that does not start a team answers `start` as `no-capability`.
   */
  say(text: string, attached?: Attached, options?: SayOptions): Promise<Done<object>>;
  /** `channels.say`: stop the team. */
  stop(): Promise<Done<object>>;
  /**
   * `files.attach`: one image, sent at once. `progress` is called as bytes leave, with the bytes sent and the total;
   * `signal` cancels it.
   */
  attach(
    file: Blob,
    name: string,
    progress?: (sent: number, total: number) => void,
    signal?: AbortSignal,
  ): Promise<Done<{ readonly attached: Attached }>>;
  /** `files.view`: the host sets the image's address; the bundle never holds one. */
  show(image: HTMLImageElement, file: FileRef): Promise<Shown>;
  /** `api.call`, contract 1.5: present only when the host states the capability. */
  readonly api?: ApplicationApi;
  /** `modules.setup`, contract 1.6: present only when the host states the capability. */
  readonly modules?: ModuleSetupApi;
  /**
   * `files.view`, contract 1.1 (R112, R114): saves the file to the person's computer under its own name. Optional: a
   * host of 1.0 has none, and a bundle then offers no download.
   */
  save?(file: FileRef): Promise<Done<object>>;
}

/** What a bundle's entry module exports. */
export type Mount = (element: HTMLElement, host: ApplicationHost) => () => void;

// The application contract, version 1.3 (docs/plans/applications.md, Version 1, R61; Version 1.4, R114): everything an application's
// bundle may ask of a server, as the `host` object it is handed. Types and constants only: this file imports nothing,
// so it is copied byte for byte into the website repository with each bundle import, and the two hosts (the daemon's
// shell, `src/app-shell/local-host.ts`, and the website's `RelayHost`) implement one interface.
//
// Adding a capability, an event type or an optional field raises `minor`; removing or changing one raises `major`
// (tests/unit/app-kit-contract.test.ts holds the lists to that). 1.1 added the host's optional `save` (R114); 1.2 the
// event `model_start` (R125: a model call begun, with no word of what it writes); 1.3 the optional `model` of
// `model_start` and `model_done` (image-generation R45: the model the call runs on, its id alone).

/** The contract this build of the kit speaks. */
export const CONTRACT = { major: 1, minor: 3 } as const;

/** Every capability of contract 1.0, sorted by code unit. A host states the ones it has now. */
export const CAPABILITIES = [
  'channels.say',
  'channels.watch',
  'files.attach',
  'files.view',
  'licences.agree',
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
}

/** A file an agent returned in a reply. `id` is the local server's id for it, absent on the website. */
export interface FileRef {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly id?: string;
}

/** An uploaded file, to send with one message. */
export interface Attached {
  readonly upload: string;
  readonly name: string;
}

/** A licence agreement the server offers before a first launch: shown as text, handed back to `agree` unchanged. */
export interface AgreementOffer {
  readonly licences: readonly { readonly title: string; readonly text: string }[];
  readonly notices: readonly { readonly title: string; readonly text: string }[];
  /** The server's own object, opaque to the bundle. */
  readonly token: unknown;
}

export type Refusal =
  | { readonly ok: false; readonly reason: 'licences'; readonly detail: string; readonly offer: AgreementOffer }
  | {
      readonly ok: false;
      readonly reason: 'no-capability' | 'partly-up' | 'refused' | 'failed' | 'timeout';
      readonly detail: string;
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
  | { readonly type: 'model_start'; readonly handle: string; readonly call: string; readonly model?: string }
  | { readonly type: 'model_delta'; readonly handle: string; readonly call: string; readonly part: string }
  /** 1.3: `model`, as `model_start`'s. */
  | {
      readonly type: 'model_done';
      readonly handle: string;
      readonly call: string;
      readonly outcome: string;
      readonly model?: string;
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
    }
  | {
      readonly type: 'tool_progress';
      readonly handle: string;
      readonly call: string;
      readonly step: number;
      readonly total: number;
      readonly at: string;
    }
  | {
      readonly type: 'tool_done';
      readonly handle: string;
      readonly call: string;
      readonly at: string;
      readonly outcome: string;
    }
  | { readonly type: 'error'; readonly reason: string; readonly detail: string }
  /** Events were lost; the host has asked for the history again and replays it. */
  | { readonly type: 'gap' };

/** A step of a launch, for the page to show while it waits. */
export interface LaunchStep {
  readonly member: string;
  readonly phase: string;
}

/** What `show` did: the image has its address; it is not stored yet; or it cannot be had. */
export type Shown = 'shown' | 'waiting' | 'gone';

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
  /** `channels.say`: one message to the team's entry. */
  say(text: string, attached?: Attached): Promise<Done<object>>;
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
  /**
   * `files.view`, contract 1.1 (R112, R114): saves the file to the person's computer under its own name. Optional: a
   * host of 1.0 has none, and a bundle then offers no download.
   */
  save?(file: FileRef): Promise<Done<object>>;
}

/** What a bundle's entry module exports. */
export type Mount = (element: HTMLElement, host: ApplicationHost) => () => void;

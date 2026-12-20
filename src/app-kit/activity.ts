// The run's activity model and its reducer (docs/plans/archive/applications.md, Version 1, R65; the umbrella's §4): the
// channel stream folded into what each agent is doing, the messages between them, the files they returned, the models
// in use with the calls to each now, and the person's requests. No DOM and no clock: the same events give the same
// model, and time is the order of events (`seq`), which the lanes and the stage's freshness read.
//
// The order of events is the order they happened, not the order they arrived (R65 as amended 2026-12-11): the website's
// relay sends the history at about four messages a second and lets every live event go ahead of it, so a message of the
// history is given the place it had among the events (`placed`), and the links, the artifacts and the requests are kept in
// that order. A view reads the newest of each as the last.
//
// A model is in use only as the server's events name it (docs/plans/archive/image-generation.md R45; the owner, 2026-12-06:
// "The front-end should not fake any interactions without server-side telemetry driving it."): a chat call's
// `model_start` or `model_done` names its model, a pack command's `tool_start` its rung. A call whose events name none
// is held, its member busy, and drawn to no model: never the roster's chat model, a summary's words or a reply's.

import { MEMBER_COLOURS, MODEL_COLOURS, cycle } from './colours.js';
import type { FileRef, MessageEvent, RunEvent, RunState } from './contract.js';

/** The person's party and node id: no member is named so, as a member's name holds no colon. */
export const PERSON = ':person';
/** A message to every member. */
export const EVERYONE = ':everyone';

/** The newest links kept (R65). */
export const LINK_LIMIT = 200;
/** The newest calls kept, for the lanes. */
export const CALL_LIMIT = 400;

export type AgentState =
  'expected' | 'idle' | 'thinking' | 'writing' | 'tool' | 'asking' | 'consulting' | 'left' | 'failed';

/** A pack command an agent is running now. */
interface ToolActivity {
  readonly module: string;
  readonly tool: string;
  readonly summary: string;
  readonly step: number;
  readonly total: number;
}

export interface Agent {
  readonly member: string;
  /** Empty until it joins. */
  readonly handle: string;
  readonly colour: string;
  /** The recipe's chat model, as the run's roster names it: a fact of the team, never a call's model (R45). */
  readonly model: string;
  readonly entry: boolean;
  readonly state: AgentState;
  /** Why it left, or what failed. */
  readonly detail: string;
  readonly tool: ToolActivity | null;
}

/** One message, between two parties: a member's name, PERSON or EVERYONE. */
export interface Link {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly conversation: string;
  readonly at: string;
  /** The whole text. */
  readonly text: string;
  readonly files: readonly FileRef[];
  readonly asks: boolean;
  /** False for a message replayed from the history: the stage draws no burst for it. */
  readonly live: boolean;
  readonly seq: number;
}

export type ArtifactKind = 'image' | 'text' | 'other';

/** A file a message carried. */
export interface Artifact {
  readonly key: string;
  readonly file: FileRef;
  readonly kind: ArtifactKind;
  readonly by: string;
  readonly conversation: string;
  readonly at: string;
  /** True only for a file in a reply to the person. */
  readonly final: boolean;
  readonly seq: number;
}

/** One call running on a model now, by its calling agent. */
interface InFlight {
  readonly agent: string;
  readonly call: string;
}

/** A distinct model the run uses (R40). */
interface ModelUse {
  readonly id: string;
  readonly label: string;
  readonly colour: string;
  /** Every agent that has called it, in the order of their first call. */
  readonly agents: readonly string[];
  readonly inFlight: readonly InFlight[];
}

/** One model call or pack command, from its first event to its last. */
interface Call {
  readonly call: string;
  readonly kind: 'model' | 'tool';
  readonly agent: string;
  /** The model it runs on; empty for a pack command that runs none. */
  readonly model: string;
  readonly module: string;
  readonly tool: string;
  readonly summary: string;
  readonly step: number;
  readonly total: number;
  /** When the server says it started, ISO 8601; empty for a model call, whose events carry no time. */
  readonly at: string;
  readonly start: number;
  /** Null while it runs. */
  readonly end: number | null;
  readonly outcome: string;
  /** The request it ran for: the one being worked on when it started, or empty. */
  readonly conversation: string;
}

type RequestState = 'waiting' | 'working' | 'done' | 'failed';

/** One conversation the person started. */
export interface Request {
  readonly conversation: string;
  /** The user id the conversation belongs to: who asked (R89). The page's own person's, or another's. */
  readonly user: string;
  readonly text: string;
  readonly at: string;
  readonly files: readonly FileRef[];
  readonly state: RequestState;
  readonly reply: Link | null;
  readonly seq: number;
}

export interface ActivityModel {
  /** The person's user id. */
  readonly user: string;
  readonly run: RunState;
  /** One a roster member, the entry first. */
  readonly agents: readonly Agent[];
  readonly links: readonly Link[];
  readonly artifacts: readonly Artifact[];
  readonly models: readonly ModelUse[];
  readonly calls: readonly Call[];
  readonly requests: readonly Request[];
  /** Every message id folded, so a repeated one changes nothing. */
  readonly seen: ReadonlySet<string>;
  /** Events of a type the kit does not know (R16). */
  readonly skipped: number;
  /** Events folded. */
  readonly seq: number;
  /** The `seq` of the last `gap`, 0 before any. */
  readonly gapAt: number;
  /** The `seq` of the last message taken from the history, 0 before any: the next one the page does not hold follows it. */
  readonly toldAt: number;
  /** The `seq` of the last member's leaving, 0 before any. */
  readonly leftAt: number;
  readonly error: { readonly reason: string; readonly detail: string } | null;
}

/** The model of a run before any event: each member `idle` when online, else `expected`; no model in use (R45). */
export function initialModel(run: RunState, user: string): ActivityModel {
  const ordered = [...run.roster.filter((m) => m.entry), ...run.roster.filter((m) => !m.entry)];
  const agents = ordered.map((m, n): Agent => ({
    member: m.member,
    handle: '',
    colour: cycle(MEMBER_COLOURS, n),
    model: m.model,
    entry: m.entry,
    state: 'expected',
    detail: '',
    tool: null,
  }));
  return withRun(
    {
      user,
      run,
      agents,
      links: [],
      artifacts: [],
      models: [],
      calls: [],
      requests: [],
      seen: new Set(),
      skipped: 0,
      seq: 0,
      gapAt: 0,
      toldAt: 0,
      leftAt: 0,
      error: null,
    },
    run,
  );
}

/** The model with a newer run state: a member online is `idle` (unless busy), one not online `expected`. */
export function withRun(model: ActivityModel, run: RunState): ActivityModel {
  const online = new Map(run.agents.map((a) => [a.member, a.handle]));
  const agents = model.agents.map((agent): Agent => {
    const handle = online.get(agent.member);
    if (handle !== undefined)
      return {
        ...agent,
        handle,
        state: agent.state === 'expected' || agent.state === 'left' ? 'idle' : agent.state,
      };
    return agent.state === 'left' || agent.state === 'failed' ? agent : { ...agent, state: 'expected', tool: null };
  });
  return { ...model, run, agents };
}

/** Folds one event into the model (R65). An unknown type raises `skipped` by one and changes nothing else. */
export function reduce(model: ActivityModel, event: RunEvent): ActivityModel {
  switch (event.type) {
    case 'message':
      return model.seen.has(event.id) ? model : message(model, event);
    case 'agent_joined':
      return setAgent(tick(model), memberOf(model, event.agent), (a) => ({
        ...a,
        handle: event.agent,
        state: 'idle',
        detail: '',
      }));
    case 'agent_left': {
      const member = memberOf(model, event.agent);
      const left = failRequests(
        setAgent(tick(model), member, (a) => ({ ...a, state: 'left', detail: event.detail, tool: null })),
      );
      // Nothing runs for a member that has gone (the daemon abandons its calls as it exits): its open calls end here.
      return endOpen({ ...left, leftAt: left.seq }, (c) => c.agent === member, LEFT);
    }
    case 'model_start':
    case 'model_delta':
      return modelHeard(model, event);
    case 'model_done':
      // A call none of whose pieces arrived (a host that sends no piece of a consequential tool's arguments, as the
      // website's relay does not) is held from its end, so its member's line to its model is drawn on every host.
      return model.calls.some((c) => c.call === event.call)
        ? callEnd(namedAtEnd(tick(model), event), event.call, event.outcome, 'thinking')
        : modelEnded(tick(model), event);
    case 'tool_start':
      return toolHeard(model, event);
    case 'tool_progress':
      return toolProgress(tick(model), event);
    case 'tool_done':
      return callEnd(tick(model), event.call, event.outcome, 'tool');
    case 'error':
      return { ...tick(model), error: { reason: event.reason, detail: event.detail } };
    case 'gap':
      // Events were lost, an open call's end among them maybe: each open call ends here, and opens again if heard of.
      return endOpen({ ...tick(model), gapAt: model.seq + 1 }, () => true, GAP);
    default:
      return { ...model, skipped: model.skipped + 1 };
  }
}

/**
 * The outcome of a call the page presumes ended, never a real one (a real outcome names no colon): its end was in
 * events lost before a `gap`, or its member left. Its own `model_done` or `tool_done`, if it comes, records the real one.
 */
export const GAP = ':gap';
export const LEFT = ':left';
const presumed = (call: Call): boolean => call.outcome === GAP || call.outcome === LEFT;

/** The busy state an open call holds its agent in. */
const busyOf = (call: Call): AgentState => (call.kind === 'model' ? 'thinking' : 'tool');

/** Every open call `which` picks ended now as `outcome`, off its model, its agent idle if that call kept it busy. */
function endOpen(model: ActivityModel, which: (call: Call) => boolean, outcome: string): ActivityModel {
  const ending = model.calls.filter((c) => c.end === null && which(c));
  if (ending.length === 0) return model;
  const ids = new Set(ending.map((c) => c.call));
  const ended: ActivityModel = {
    ...model,
    calls: model.calls.map((c) => (ids.has(c.call) && c.end === null ? { ...c, end: model.seq, outcome } : c)),
    models: model.models.map((m) => ({ ...m, inFlight: m.inFlight.filter((f) => !ids.has(f.call)) })),
  };
  return ending.reduce(
    (now, call) =>
      setAgent(now, call.agent, (a) => (a.state === busyOf(call) ? { ...a, state: 'idle', tool: null } : a)),
    ended,
  );
}

/** A call ended by a gap is heard of again, so it is running: open once more, on its model, its agent busy with it. */
function reopen(model: ActivityModel, call: Call): ActivityModel {
  const calls = model.calls.map((c) => (c === call ? { ...c, end: null, outcome: '' } : c));
  const models = model.models.map((m) =>
    m.id === call.model ? { ...m, inFlight: [...m.inFlight, { agent: call.agent, call: call.call }] } : m,
  );
  const tool: ToolActivity | null =
    call.kind === 'tool'
      ? { module: call.module, tool: call.tool, summary: call.summary, step: call.step, total: call.total }
      : null;
  return setAgent({ ...model, calls, models }, call.agent, (a) => ({ ...a, state: busyOf(call), tool }));
}

/**
 * A model call's start or piece: the call begins at the first of them, or opens again after a gap ended it. A piece
 * names no model: a call first heard of by one is held on none.
 */
function modelHeard(
  model: ActivityModel,
  event: { readonly handle: string; readonly call: string; readonly model?: string },
): ActivityModel {
  const known = model.calls.find((c) => c.call === event.call);
  if (known === undefined) return modelStart(tick(model), event);
  return known.outcome === GAP ? reopen(tick(model), known) : model;
}

/** Folds a list of events, in order. */
export function reduceAll(model: ActivityModel, events: readonly RunEvent[]): ActivityModel {
  return events.reduce(reduce, model);
}

/** The member a handle names: from the run's agents, else the handle without a trailing `-<digits>`. */
export function memberOf(model: ActivityModel, handle: string): string {
  const online = model.run.agents.find((a) => a.handle === handle);
  if (online !== undefined) return online.member;
  const known = model.agents.find((a) => a.handle === handle);
  if (known !== undefined) return known.member;
  // A handle as the channel issues it: accepts "director-1" → "director"; leaves "critic" as it is.
  // Tester: https://regex101.com/?regex=-%5Cd%2B%24&testString=director-12
  return handle.replace(/-\d+$/, '');
}

/**
 * A message's party: the person, everyone, or a member. The person is the page's own user or `owner`, the user the
 * message's conversation belongs to: a request another person sent (an invited person, the same server's other page)
 * is a request all the same, drawn and followed as the page's own, and named for who sent it (R89).
 */
function partyOf(model: ActivityModel, who: string, owner: string): string {
  if (who === model.user || who === owner) return PERSON;
  if (who === 'everyone') return EVERYONE;
  return memberOf(model, who);
}

const tick = (model: ActivityModel): ActivityModel => ({ ...model, seq: model.seq + 1 });

function setAgent(model: ActivityModel, member: string, change: (agent: Agent) => Agent): ActivityModel {
  if (!model.agents.some((a) => a.member === member)) return model;
  return { ...model, agents: model.agents.map((a) => (a.member === member ? change(a) : a)) };
}

/** The kind of a file, by its name's extension. */
export function kindOf(name: string): ArtifactKind {
  const extension = name.slice(name.lastIndexOf('.') + 1).toLowerCase();
  if (['png', 'jpg', 'jpeg', 'webp'].includes(extension)) return 'image';
  if (['json', 'txt', 'md'].includes(extension)) return 'text';
  return 'other';
}

/** Something with a place in the order of events. */
interface Placed {
  readonly seq: number;
}

const inOrder = <T extends Placed>(items: readonly T[]): readonly T[] => items.toSorted((a, b) => a.seq - b.seq);

/**
 * The model with one more event counted, and that event's `seq`. A live event happened after every other: it is the
 * last. A message of the history takes the place it had, and each event after it moves one on. It follows every message
 * the history told before it, since a host keeps the history's order, whatever the server's clock says. It comes before
 * every live event since the last gap, since a host reads the history as its live stream opens and gives a message of
 * both once. It was lost in that gap, so follows it, unless an event heard live before the gap is of a later time: the
 * gap then came while the history before it still waited. (A model call has no time: one open at such a gap keeps its
 * place, and belongs to no request told after it.)
 */
function placed(before: ActivityModel, event: MessageEvent): { readonly model: ActivityModel; readonly seq: number } {
  const model = tick(before);
  if (!event.history) return { model, seq: model.seq };
  const time = Date.parse(event.at);
  const next = Math.max(model.gapAt, model.toldAt) + 1;
  const heard = [...model.links.filter((l) => l.live), ...model.calls.map((c) => ({ at: c.at, seq: c.start }))];
  const later = heard.filter((each) => each.seq < next && Date.parse(each.at) > time).map((each) => each.seq);
  const seq = Math.max(model.toldAt + 1, Math.min(next, ...later));
  return { model: { ...(seq === model.seq ? model : movedOn(model, seq)), toldAt: seq }, seq };
}

/** The model with the place `from` left free: every event at it or after it moved one on. */
function movedOn(model: ActivityModel, from: number): ActivityModel {
  const moved = (seq: number): number => (seq >= from ? seq + 1 : seq);
  const at = <T extends Placed>(item: T): T => ({ ...item, seq: moved(item.seq) });
  return {
    ...model,
    links: model.links.map(at),
    artifacts: model.artifacts.map(at),
    requests: model.requests.map((r) => ({ ...at(r), reply: r.reply === null ? null : at(r.reply) })),
    calls: model.calls.map((c) => ({ ...c, start: moved(c.start), end: c.end === null ? null : moved(c.end) })),
    gapAt: moved(model.gapAt),
    leftAt: moved(model.leftAt),
  };
}

function message(before: ActivityModel, event: MessageEvent): ActivityModel {
  const { model, seq } = placed(before, event);
  const from = partyOf(model, event.from, event.user);
  const to = partyOf(model, event.to, event.user);
  const link: Link = {
    id: event.id,
    from,
    to,
    kind: event.kind,
    conversation: event.conversation,
    at: event.at,
    text: event.text,
    files: event.files,
    asks: event.asks,
    live: !event.history,
    seq,
  };
  const final = to === PERSON && from !== PERSON;
  const artifacts = event.files.map((file, n): Artifact => ({
    key: `${event.id}/${String(n)}`,
    file,
    kind: kindOf(file.name),
    by: from,
    conversation: event.conversation,
    at: event.at,
    final,
    seq,
  }));
  const links = inOrder([...model.links, link]);
  const folded: ActivityModel = {
    ...model,
    seen: new Set([...model.seen, event.id]),
    links: links.slice(-LINK_LIMIT),
    artifacts: inOrder([...model.artifacts, ...artifacts]),
    requests: requestsAfter(model.requests, links, link, event.user),
  };
  return event.history ? recalled(folded, link) : agentsAfter(folded, link);
}

/**
 * The requests after a message, in order: a new one for the person's first message of a conversation, its state moved by
 * each message of the conversation already held (a live one may arrive before the request it belongs to); else the
 * conversation's request's state moved by this one.
 */
function requestsAfter(
  requests: readonly Request[],
  links: readonly Link[],
  link: Link,
  user: string,
): readonly Request[] {
  const known = requests.find((r) => r.conversation === link.conversation);
  if (link.from !== PERSON) return requests.map((r) => (r === known ? requestAfter(r, link) : r));
  // The person's later message in the conversation (an answer to a question) is no request of its own.
  if (known !== undefined && known.seq < link.seq) return requests;
  const asked: Request = {
    conversation: link.conversation,
    user,
    text: link.text,
    at: link.at,
    files: link.files,
    state: known?.state ?? 'waiting',
    reply: known?.reply ?? null,
    seq: link.seq,
  };
  const opened =
    known === undefined
      ? links.filter((l) => l.conversation === link.conversation && l.from !== PERSON).reduce(requestAfter, asked)
      : asked;
  return inOrder([...requests.filter((r) => r !== known), opened]);
}

/** A request after a member's message in its conversation: done at the first reply to the person, else at work. */
function requestAfter(request: Request, link: Link): Request {
  const reply = link.to === PERSON && link.kind !== 'status' && !link.asks;
  if (reply && (request.reply === null || link.seq < request.reply.seq))
    return { ...request, state: 'done', reply: link };
  // A step of the history is told, not taken: it starts no request again that stopped.
  if (request.state === 'done' || (request.state === 'failed' && !link.live)) return request;
  return { ...request, state: 'working' };
}

/**
 * The model after a message of the history: what the live events heard before it could not say. A call after it that was
 * held for no request, or an older one, while its own was not yet known is its request's; a call held for a request this
 * message says was answered before it is another's; a request a call ran for is at work; and one that nothing has been
 * heard of since a member left stopped with it.
 */
function recalled(model: ActivityModel, link: Link): ActivityModel {
  const request = model.requests.find((r) => r.conversation === link.conversation);
  if (request === undefined) return model;
  const open = (r: Request, call: Call): boolean =>
    r.seq < call.start && (r.reply === null || r.reply.seq > call.start);
  const calls = model.calls.map((call): Call => {
    const held = model.requests.find((r) => r.conversation === call.conversation);
    const newer = open(request, call) && (held === undefined || held.seq < request.seq);
    const over = held === request && !open(request, call);
    if (!newer && !over) return call;
    return { ...call, conversation: model.requests.findLast((r) => open(r, call))?.conversation ?? '' };
  });
  const requests = model.requests.map((r): Request => {
    const starts = calls.filter((c) => c.conversation === r.conversation).map((c) => c.start);
    if (r.state === 'done' || r.state === 'failed' || (r.state === 'waiting' && starts.length === 0)) return r;
    const steps = model.links.filter((l) => l.conversation === r.conversation).map((l) => l.seq);
    return { ...r, state: Math.max(r.seq, ...starts, ...steps) < model.leftAt ? 'failed' : 'working' };
  });
  return { ...model, calls, requests };
}

/** What a live message does to its parties: the sender asks, consults or is done; a consulting reader is answered. */
function agentsAfter(model: ActivityModel, link: Link): ActivityModel {
  const entry = model.agents.find((a) => a.entry)?.member;
  const isMember = (party: string): boolean => model.agents.some((a) => a.member === party);
  const senderState = (): AgentState => {
    if (link.to === PERSON && link.asks) return 'asking';
    if (link.from === entry && isMember(link.to)) return 'consulting';
    return 'idle';
  };
  const sent = setAgent(model, link.from, (a) => ({ ...a, state: senderState(), tool: null }));
  return setAgent(sent, link.to, (a) => (a.state === 'consulting' ? { ...a, state: 'idle' } : a));
}

/** The request being worked on now: the newest not yet answered. */
function currentRequest(model: ActivityModel): Request | undefined {
  return model.requests.findLast((r) => r.state === 'waiting' || r.state === 'working');
}

/** A waiting request moves to `working` when an agent starts on it. */
function working(model: ActivityModel): ActivityModel {
  const current = currentRequest(model);
  if (current?.state !== 'waiting') return model;
  return {
    ...model,
    requests: model.requests.map((r) => (r === current ? { ...r, state: 'working' } : r)),
  };
}

/** A member left: a request being worked on cannot be answered. */
function failRequests(model: ActivityModel): ActivityModel {
  return {
    ...model,
    requests: model.requests.map((r) => (r.state === 'working' ? { ...r, state: 'failed' } : r)),
  };
}

/** Adds a call to its model's list, the model first listed at its first use. */
function useModel(model: ActivityModel, id: string, label: string, agent: string, call: string): readonly ModelUse[] {
  const listed = model.models.some((m) => m.id === id)
    ? model.models
    : [...model.models, { id, label, colour: cycle(MODEL_COLOURS, model.models.length), agents: [], inFlight: [] }];
  return listed.map((m) =>
    m.id === id
      ? {
          ...m,
          agents: m.agents.includes(agent) ? m.agents : [...m.agents, agent],
          inFlight: [...m.inFlight, { agent, call }],
        }
      : m,
  );
}

function addCall(model: ActivityModel, call: Omit<Call, 'start' | 'end' | 'outcome' | 'conversation'>): ActivityModel {
  const started: Call = {
    ...call,
    start: model.seq,
    end: null,
    outcome: '',
    conversation: currentRequest(model)?.conversation ?? '',
  };
  return { ...model, calls: [...model.calls, started].slice(-CALL_LIMIT) };
}

/** A model call starts at its `model_start` or first piece, on the model its event names, else on none (R45). */
function modelStart(
  model: ActivityModel,
  event: { readonly handle: string; readonly call: string; readonly model?: string },
): ActivityModel {
  const agent = memberOf(model, event.handle);
  const chat = event.model ?? '';
  const withCall = addCall(model, {
    call: event.call,
    kind: 'model',
    agent,
    model: chat,
    module: '',
    tool: '',
    summary: '',
    step: 0,
    total: 0,
    at: '',
  });
  const used = chat === '' ? withCall : { ...withCall, models: useModel(withCall, chat, chat, agent, event.call) };
  return working(setAgent(used, agent, (a) => ({ ...a, state: 'thinking' })));
}

/**
 * A call held on no model (its start named none, or only its pieces were heard) whose `model_done` names one: on that
 * model now, its agent listed there, so its line is drawn from the end's word; the call is not put in flight.
 */
function namedAtEnd(model: ActivityModel, event: Extract<RunEvent, { type: 'model_done' }>): ActivityModel {
  const named = event.model;
  const call = model.calls.find((c) => c.call === event.call && c.model === '');
  if (named === undefined || call === undefined) return model;
  const listed = useModel(model, named, named, call.agent, call.call).map((m) =>
    m.id === named ? { ...m, inFlight: m.inFlight.filter((f) => f.call !== call.call) } : m,
  );
  return {
    ...model,
    models: listed,
    calls: model.calls.map((c) => (c === call ? { ...c, model: named } : c)),
  };
}

/**
 * A model call first heard of at its end: held as ended, its agent listed on the model the end names (none when it
 * names none), nothing in flight, no member's state changed; a waiting request is being worked on, as at a call's
 * first piece.
 */
function modelEnded(model: ActivityModel, event: Extract<RunEvent, { type: 'model_done' }>): ActivityModel {
  const agent = memberOf(model, event.handle);
  const chat = event.model ?? '';
  const held = addCall(model, {
    call: event.call,
    kind: 'model',
    agent,
    model: chat,
    module: '',
    tool: '',
    summary: '',
    step: 0,
    total: 0,
    at: '',
  });
  const calls = held.calls.map((c) => (c.call === event.call ? { ...c, end: model.seq, outcome: event.outcome } : c));
  if (chat === '') return working({ ...held, calls });
  const models = useModel(held, chat, chat, agent, event.call).map((m) =>
    m.id === chat ? { ...m, inFlight: m.inFlight.filter((f) => f.call !== event.call) } : m,
  );
  return working({ ...held, calls, models });
}

/**
 * A pack command's start: a new call, or one the page knows heard of again. A host sends a page that comes back while a
 * call runs its start again (the web plan live-reconnect.md R7): a call a gap presumed ended opens once more, and one
 * still open, truly ended or ended by its member's leaving is left as it is, so no call is held twice and a member that
 * left is never drawn back.
 */
function toolHeard(model: ActivityModel, event: Extract<RunEvent, { type: 'tool_start' }>): ActivityModel {
  const known = model.calls.find((c) => c.call === event.call);
  if (known === undefined) return toolStart(tick(model), event);
  return known.end !== null && known.outcome === GAP ? reopen(tick(model), known) : model;
}

/** A pack command's call, on the rung its `tool_start` names, else on no model (R45). */
function toolStart(model: ActivityModel, event: Extract<RunEvent, { type: 'tool_start' }>): ActivityModel {
  const agent = memberOf(model, event.handle);
  const runsOn = event.rung === undefined ? null : { id: event.rung, label: event.rung };
  const withCall = addCall(model, {
    call: event.call,
    kind: 'tool',
    agent,
    model: runsOn?.id ?? '',
    module: event.module,
    tool: event.tool,
    summary: event.summary,
    step: 0,
    total: 0,
    at: event.at,
  });
  const used =
    runsOn === null
      ? withCall
      : { ...withCall, models: useModel(withCall, runsOn.id, runsOn.label, agent, event.call) };
  const activity: ToolActivity = { module: event.module, tool: event.tool, summary: event.summary, step: 0, total: 0 };
  return working(setAgent(used, agent, (a) => ({ ...a, state: 'tool', tool: activity })));
}

function toolProgress(model: ActivityModel, event: Extract<RunEvent, { type: 'tool_progress' }>): ActivityModel {
  const heard = model.calls.find((c) => c.call === event.call);
  if (heard === undefined) return model;
  const opened = heard.outcome === GAP ? reopen(model, heard) : model;
  const call = opened.calls.find((c) => c.call === event.call);
  if (call === undefined) throw new Error(`the call ${event.call} was lost reopening it`);
  return progressOf(opened, call, event);
}

function progressOf(
  model: ActivityModel,
  call: Call,
  event: Extract<RunEvent, { type: 'tool_progress' }>,
): ActivityModel {
  const calls = model.calls.map((c) => (c === call ? { ...c, step: event.step, total: event.total } : c));
  return setAgent({ ...model, calls }, call.agent, (a) =>
    a.tool === null ? a : { ...a, tool: { ...a.tool, step: event.step, total: event.total } },
  );
}

/**
 * A call ends: off its model's list of calls now, and its agent idle again if it was in that call's state. A call the
 * page presumed ended (`GAP`, `LEFT`) takes its real end and outcome, and nothing else changes: it was already off its
 * model, and its agent may be busy with another call since.
 */
function callEnd(model: ActivityModel, id: string, outcome: string, busy: AgentState): ActivityModel {
  const late = model.calls.find((c) => c.call === id && c.end !== null && presumed(c));
  if (late !== undefined)
    return { ...model, calls: model.calls.map((c) => (c === late ? { ...c, end: model.seq, outcome } : c)) };
  const call = model.calls.find((c) => c.call === id && c.end === null);
  if (call === undefined) return model;
  const calls = model.calls.map((c) => (c === call ? { ...c, end: model.seq, outcome } : c));
  const models = model.models.map((m) =>
    m.id === call.model ? { ...m, inFlight: m.inFlight.filter((f) => f.call !== id) } : m,
  );
  return setAgent({ ...model, calls, models }, call.agent, (a) =>
    a.state === busy ? { ...a, state: 'idle', tool: null } : a,
  );
}

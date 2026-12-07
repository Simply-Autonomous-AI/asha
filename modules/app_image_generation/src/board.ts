// The board: the five stages of an image and a card a request in each (docs/plans/applications.md, Version 1, "The
// page", R71), from the reducer's model alone. Read is the analyst's consult, Write the writer's, Draw the artist's
// `generate` or `edit` with its step and total (the artist alone draws, since image-generation R37, 2026-12-05), Review
// the critic's consult with its verdict (titled Look until image-generation R38 (a), 2026-12-06; its id is still
// `look`), Reply the director's reply.
// A card's state comes from the messages of its request's conversation, so a page rejoining from the history draws the
// same board as one open throughout (R72); a step and total, which only live tool events carry, show only while a card
// is in work.

import {
  GAP,
  LEFT,
  PERSON,
  type ActivityModel,
  type Agent,
  type Artifact,
  type Link,
  type Request,
} from '../../../src/app-kit/activity.js';

export type StageId = 'read' | 'write' | 'draw' | 'look' | 'reply';
/**
 * `skipped`: the request is done and no message of this step was seen, so the step is not shown done (short review
 * 2026-12-06 L5; the owner, 2026-12-06: "The front-end should not fake any interactions").
 */
type CardState = 'waiting' | 'working' | 'done' | 'failed' | 'skipped';
export type Verdict = 'accept' | 'revise';

/** One stage: its column's title, the member who does it (`entry` for the team's entry), and its step in the plan. */
export interface Stage {
  readonly id: StageId;
  readonly title: string;
  readonly member: 'analyst' | 'writer' | 'artist' | 'critic' | 'entry';
  readonly step: string;
}

export const STAGES: readonly Stage[] = [
  { id: 'read', title: 'Read', member: 'analyst', step: 'Read the message' },
  { id: 'write', title: 'Write', member: 'writer', step: 'Write the caption' },
  { id: 'draw', title: 'Draw', member: 'artist', step: 'Draw the image' },
  { id: 'look', title: 'Review', member: 'critic', step: 'Review the image' },
  { id: 'reply', title: 'Reply', member: 'entry', step: 'Reply with the image' },
];

interface Card {
  readonly stage: StageId;
  /** The request's conversation. */
  readonly request: string;
  /** The request as the person wrote it. */
  readonly title: string;
  readonly state: CardState;
  /** The member who does it. */
  readonly member: string;
  readonly colour: string;
  /** The command's step and step count, while Draw is in work; else 0. */
  readonly step: number;
  readonly total: number;
  readonly verdict: Verdict | null;
}

export interface Column {
  readonly stage: Stage;
  /** Newest request first. */
  readonly cards: readonly Card[];
  readonly done: number;
}

/** The critic's verdict: REVISE wins over an ACCEPT beside it, as the director reads it. */
// Accepts "REVISE: add steam" and "ACCEPT"; rejects "REVISED" and "ACCEPTED".
// Tester: https://regex101.com/?regex=%5CbREVISE%3A&testString=REVISE%3A%20add%20steam%0AREVISED
const REVISE = /\bREVISE:/;
// The critic's acceptance: accepts "ACCEPT"; rejects "ACCEPTED".
// Tester: https://regex101.com/?regex=%5CbACCEPT%5Cb&testString=ACCEPT%0AACCEPTED
const ACCEPT = /\bACCEPT\b/;

export function verdictOf(text: string): Verdict | null {
  if (REVISE.test(text)) return 'revise';
  return ACCEPT.test(text) ? 'accept' : null;
}

/** The member a stage names, the entry's own name for `entry`. */
function memberOf(model: ActivityModel, stage: Stage): string {
  if (stage.member !== 'entry') return stage.member;
  return model.agents.find((a) => a.entry)?.member ?? '';
}

/** A state for a step that has not started: waiting; stopped with its request; skipped once its request is done. */
function notStarted(request: Request): CardState {
  if (request.state === 'done') return 'skipped';
  return request.state === 'failed' ? 'failed' : 'waiting';
}

/** A consult step: working from the entry's message to the member, done at the member's answer. */
function consultCard(
  links: readonly Link[],
  entry: string,
  member: string,
  request: Request,
): Pick<Card, 'state' | 'verdict'> {
  const asked = links.findIndex((l) => l.from === entry && l.to === member);
  const answer = asked === -1 ? undefined : links.slice(asked + 1).find((l) => l.from === member && l.to === entry);
  if (answer !== undefined) return { state: 'done', verdict: verdictOf(answer.text) };
  if (asked === -1) return { state: notStarted(request), verdict: null };
  return { state: request.state === 'failed' ? 'failed' : 'working', verdict: null };
}

/** The Draw step: the artist's newest generate or edit; done once the critic has been asked, or the reply is in. */
function drawCard(
  model: ActivityModel,
  links: readonly Link[],
  entry: string,
  artist: string,
  request: Request,
): Pick<Card, 'state' | 'step' | 'total'> {
  const call = model.calls.findLast(
    (c) =>
      c.conversation === request.conversation && c.agent === artist && (c.tool === 'generate' || c.tool === 'edit'),
  );
  const looked = links.some((l) => l.from === entry && l.to === 'critic');
  // The step is over once the critic is asked or the request is: whatever the page then knows of the call.
  const over = looked || request.state === 'done';
  // A call the page lost track of at a gap is not done: it stays in work, at the step it had, until it is heard of.
  if (call !== undefined && !over && (call.end === null || call.outcome === GAP)) {
    if (request.state === 'failed') return { state: 'failed', step: 0, total: 0 };
    return { state: 'working', step: call.step, total: call.total };
  }
  // The artist left with the call open: the draw did not finish.
  if (call?.outcome === LEFT && !over) return { state: 'failed', step: 0, total: 0 };
  if (call !== undefined || looked) return { state: 'done', step: 0, total: 0 };
  return { state: notStarted(request), step: 0, total: 0 };
}

function cardOf(model: ActivityModel, stage: Stage, request: Request): Card {
  const entry = memberOf(model, { ...stage, member: 'entry' });
  const member = memberOf(model, stage);
  const links = model.links.filter((l) => l.conversation === request.conversation);
  const base = {
    stage: stage.id,
    request: request.conversation,
    title: request.text,
    member,
    colour: model.agents.find((a) => a.member === member)?.colour ?? '',
    step: 0,
    total: 0,
    verdict: null,
  };
  if (stage.id === 'draw') return { ...base, ...drawCard(model, links, entry, member, request) };
  if (stage.id === 'reply') {
    const replied = request.reply !== null && request.reply.to === PERSON;
    return { ...base, state: replied ? 'done' : notStarted(request) };
  }
  return { ...base, ...consultCard(links, entry, member, request) };
}

/** The board's five columns, a card a request in each, newest first (R71). */
export function boardOf(model: ActivityModel): readonly Column[] {
  const requests = model.requests.toReversed();
  return STAGES.map((stage) => {
    const cards = requests.map((r) => cardOf(model, stage, r));
    return { stage, cards, done: cards.filter((c) => c.state === 'done').length };
  });
}

/** The messages of one step of one request, in order: what the drawer shows. */
export function stepLinks(model: ActivityModel, request: string, stage: StageId): readonly Link[] {
  const entry = model.agents.find((a) => a.entry)?.member ?? '';
  const of = STAGES.find((s) => s.id === stage);
  const links = model.links.filter((l) => l.conversation === request);
  if (of === undefined) return [];
  if (stage === 'reply') return links.filter((l) => l.from === PERSON || l.to === PERSON);
  return links.filter((l) => (l.from === entry && l.to === of.member) || (l.from === of.member && l.to === entry));
}

/** One step of the newest request, as the progress bar draws it. */
interface Segment {
  readonly stage: Stage;
  readonly state: Card['state'];
  /** How much of the step is done, 0 to 1: Draw's step of its total while it is in work, 1 once done, 0 skipped. */
  readonly part: number;
}

/** Where the newest request is (R43 (g)): drawn, never written out as a count. */
export interface Progress {
  /** `none` with nothing asked; `stopped` when a step failed; `done` once all five are. */
  readonly state: 'none' | 'running' | 'done' | 'stopped';
  readonly done: number;
  readonly total: number;
  readonly segments: readonly Segment[];
  /** The title of the step it is at, or '' when none is asked or all are done. */
  readonly at: string;
}

function partOf(card: Card | undefined): number {
  if (card === undefined) return 0;
  if (card.state === 'done') return 1;
  return card.state === 'working' && card.total > 0 ? card.step / card.total : 0;
}

/** The newest request's progress: a segment a step. */
export function progressOf(columns: readonly Column[]): Progress {
  const segments = columns.map((column) => {
    const card = column.cards[0];
    return { stage: column.stage, state: card?.state ?? 'waiting', part: partOf(card) };
  });
  const total = segments.length;
  const done = segments.filter((s) => s.state === 'done').length;
  if (columns.some((c) => c.cards.length === 0)) return { state: 'none', done: 0, total, segments, at: '' };
  // A skipped step is over, not done: the request is at the first step neither.
  const at = segments.find((s) => s.state !== 'done' && s.state !== 'skipped');
  if (at === undefined) return { state: 'done', done, total, segments, at: '' };
  const state = segments.some((s) => s.state === 'failed') ? 'stopped' : 'running';
  return { state, done, total, segments, at: at.stage.title };
}

/**
 * The progress bar's name for a screen reader, never shown (R43 (g)): the count the bar draws, and the step it is at.
 */
export function progressLabel(progress: Progress): string {
  const count = `${String(progress.done)} of ${String(progress.total)} steps done`;
  if (progress.state === 'stopped') return `${count}, stopped at ${progress.at}`;
  return progress.state === 'running' ? `${count}, now ${progress.at}` : count;
}

/** One step that occurred for a request (R43 (h)): a consult of a member, or the entry's reply to the person. */
export interface MadeStep {
  readonly member: string;
  readonly colour: string;
  /** The member's stage's title: Read, Write, Draw, Review or Reply. */
  readonly title: string;
  /** What the member was asked: the entry's message to it, or the person's request for the entry's own step. */
  readonly input: string;
  /** What it answered, or null when no answer has reached this page. */
  readonly output: string | null;
  /** The models it ran on: those the server named for the calls this page holds for the step (image-generation R45). */
  readonly models: readonly string[];
}

/** The models of a member's calls for `conversation` from seq `from` to `to` (open-ended when `to` is undefined). */
export function stepModels(
  model: ActivityModel,
  member: string,
  conversation: string,
  from: number,
  to?: number,
): readonly string[] {
  const held = model.calls
    .filter((c) => c.agent === member && c.conversation === conversation && c.model !== '')
    .filter((c) => c.start >= from && (to === undefined || c.start <= to))
    .map((c) => c.model);
  // No call of it is held (a history holds messages alone): no model is named, as none is guessed (R45).
  return [...new Set(held)];
}

/** One consult the entry made for a request: its message to a member, and that member's next message back. */
export interface Consult {
  readonly agent: Agent;
  readonly ask: Link;
  /** Null while no answer has reached this page. */
  readonly answer: Link | null;
}

/**
 * Each consult the entry made for one request, in order: every message of the request's conversation from the entry to
 * another roster member, with that member's next message back to the entry. "How it was made" and the Running view's
 * timeline (lanes.ts) both read these, so they cannot disagree.
 */
export function consultsOf(model: ActivityModel, request: Request): readonly Consult[] {
  const entry = model.agents.find((a) => a.entry);
  if (entry === undefined) return [];
  const links = model.links.filter((l) => l.conversation === request.conversation);
  return links.flatMap((ask, at): Consult[] => {
    const agent = model.agents.find((a) => a.member === ask.to && !a.entry);
    if (ask.from !== entry.member || agent === undefined) return [];
    const answer = links.slice(at + 1).find((l) => l.from === agent.member && l.to === entry.member);
    return [{ agent, ask, answer: answer ?? null }];
  });
}

/** The models the entry ran on for a request: it runs a script, so only a call this page holds is a model it used. */
export function entryModels(model: ActivityModel, entry: string, conversation: string): readonly string[] {
  return stepModels(model, entry, conversation, 0);
}

/**
 * The steps that occurred for one request, in order (R43 (h)): each consult the entry made, with what it sent and what
 * came back, then the entry's own step, from the person's request to its reply. All of it is the conversation's
 * messages, which a live page and one rejoining from the history both hold.
 */
export function madeSteps(model: ActivityModel, request: Request): readonly MadeStep[] {
  const entry = model.agents.find((a) => a.entry);
  if (entry === undefined) return [];
  const titleOf = (member: string): string => STAGES.find((s) => s.member === member)?.title ?? '';
  const consults = consultsOf(model, request).map(({ agent, ask, answer }): MadeStep => ({
    member: agent.member,
    colour: agent.colour,
    title: titleOf(agent.member),
    input: ask.text,
    output: answer?.text ?? null,
    models: stepModels(model, agent.member, request.conversation, ask.seq, answer?.seq),
  }));
  const own: MadeStep = {
    member: entry.member,
    colour: entry.colour,
    title: titleOf('entry'),
    input: request.text,
    output: request.reply?.text ?? null,
    models: entryModels(model, entry.member, request.conversation),
  };
  return [...consults, own];
}

/** The reply an artifact came in: its key's part before the slash (activity.ts keys a returned file `<reply>/<n>`). */
const replyOf = (artifact: Artifact): string => artifact.key.slice(0, artifact.key.indexOf('/'));

/**
 * Each reply's final image, newest first: the past images (R72; decided 3, one channel's history). A reply's final image
 * is its last (Version 1.4, R109, R110): the pictures before it are the ones drawn along the way.
 */
export function pastImages(model: ActivityModel): readonly Artifact[] {
  const images = model.artifacts.filter((a) => a.final && a.kind === 'image');
  return images.filter((a, i) => !images.slice(i + 1).some((later) => replyOf(later) === replyOf(a))).toReversed();
}

/**
 * The newest request with a reply, that reply's final image (its last, R109) and the images before it, in the order the
 * team drew them.
 */
export function newestResult(model: ActivityModel): {
  readonly request: Request;
  readonly image: Artifact | null;
  readonly along: readonly Artifact[];
} | null {
  const request = model.requests.findLast((r) => r.state === 'done' && r.reply !== null);
  if (request === undefined) return null;
  const images = model.artifacts.filter(
    (a) => a.final && a.kind === 'image' && replyOf(a) === (request.reply?.id ?? ''),
  );
  return { request, image: images.at(-1) ?? null, along: images.slice(0, -1) };
}

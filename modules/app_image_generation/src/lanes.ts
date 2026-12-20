// The Running view's timeline (docs/plans/archive/low-text-round.md R1; the heading it keeps for a screen reader is "Who
// worked when", applications R71): a lane a roster member in the order of the stages, and in it a bar for each step
// that began — a consult the entry made of that member, and the entry's own reply once it is in. All of it is the
// reducer's model alone. Time is the order of events (`seq`, this page's own count of what it has folded), so the
// lanes need no clock, the same events give the same lanes, and a bar grows as the server's events arrive and by
// nothing else (the owner, 2026-12-06: "The front-end should not fake any interactions without server-side telemetry
// driving it.").

import type { ActivityModel, Request } from '../../../src/app-kit/activity.js';
import { consultsOf, entryModels, stepModels, STAGES, type Stage, type StageId } from './board.js';

/** A step's state: asked and not yet answered; answered (or its request's reply is in); or stopped with its request. */
type StepState = 'working' | 'done' | 'failed';

/** One step that began, as a bar. */
interface StepBar {
  /** The consult message's id, or `reply` for the entry's own step: what the view keeps a bar by. */
  readonly key: string;
  readonly stage: StageId;
  readonly state: StepState;
  /** Where it starts and how long it is, each a percent of the request's span to two decimals (`40.91%`). */
  readonly left: string;
  readonly width: string;
  /** A Draw step in work: the open command's step of its total, a whole percent (`13%`); null for any other bar. */
  readonly progress: string | null;
  /** Its name: the stage's title, its state in a word, then the models the server named for its calls. */
  readonly name: string;
}

export interface StepLane {
  readonly member: string;
  readonly colour: string;
  readonly entry: boolean;
  readonly bars: readonly StepBar[];
}

/** The key of the entry's own step. */
const REPLY = 'reply';
const PERCENT = 100;
/** A bar's place, to two decimals of a percent. */
const PLACES = 2;
/** A state in a word, as a bar's name says it. */
const STATE_WORD = { working: 'running', done: 'done', failed: 'stopped' } as const satisfies Readonly<
  Record<StepState, string>
>;

const rounded = (percent: number): number => Number(percent.toFixed(PLACES));

/** The request's span of events: where its bars start counting, and the event no bar passes. */
interface Span {
  readonly from: number;
  readonly to: number;
}

/**
 * From the request's own `seq` to: its reply's once it is done; for a request that stopped, the last of its
 * conversation's messages and its calls' starts and ends, so nothing that happens after moves a bar; and the newest
 * event while it is in work.
 */
function spanOf(model: ActivityModel, request: Request): Span {
  const from = request.seq;
  if (request.reply !== null) return { from, to: request.reply.seq };
  if (request.state !== 'failed') return { from, to: model.seq };
  const messages = model.links.filter((l) => l.conversation === request.conversation).map((l) => l.seq);
  const calls = model.calls
    .filter((c) => c.conversation === request.conversation)
    .flatMap((c) => (c.end === null ? [c.start] : [c.start, c.end]));
  return { from, to: Math.max(from, ...messages, ...calls) };
}

/**
 * A bar's place from event `start` to `end`, each held inside the span. Each percent is rounded to two decimals; where
 * the two rounded would pass 100 between them (96.875 and 3.125 give 96.88 and 3.13) the length gives way, so no bar
 * passes the track's end.
 */
function placeOf(span: Span, start: number, end: number): Pick<StepBar, 'left' | 'width'> {
  const length = Math.max(1, span.to - span.from);
  const inside = (seq: number): number => Math.min(Math.max(seq, span.from), span.to);
  const from = inside(start);
  const left = rounded((PERCENT * (from - span.from)) / length);
  const width = Math.min(rounded((PERCENT * (inside(end) - from)) / length), PERCENT - left);
  return { left: `${left.toFixed(PLACES)}%`, width: `${width.toFixed(PLACES)}%` };
}

const nameOf = (stage: Stage, state: StepState, models: readonly string[]): string =>
  [stage.title, STATE_WORD[state], ...models].join(', ');

/** How far a member's open command for the request has come, a whole percent; 0 with none open or no total yet. */
function drawn(model: ActivityModel, member: string, conversation: string): string {
  const open = model.calls.findLast(
    (c) => c.kind === 'tool' && c.agent === member && c.conversation === conversation && c.end === null,
  );
  const part = open === undefined || open.total <= 0 ? 0 : open.step / open.total;
  return `${String(Math.round(PERCENT * part))}%`;
}

/** A member's bars for the request: one a consult, from the consult to its answer, or to the span's end with none. */
function consultBars(model: ActivityModel, request: Request, span: Span, member: string): readonly StepBar[] {
  const stage = STAGES.find((s) => s.member === member);
  // A member with no stage has a lane and no step to draw: a bar is a stage's.
  if (stage === undefined) return [];
  return consultsOf(model, request)
    .filter((consult) => consult.agent.member === member)
    .map(({ ask, answer }): StepBar => {
      const answered = answer !== null || request.reply !== null;
      const stopped: StepState = request.state === 'failed' ? 'failed' : 'working';
      const state: StepState = answered ? 'done' : stopped;
      const models = stepModels(model, member, request.conversation, ask.seq, answer?.seq);
      return {
        key: ask.id,
        stage: stage.id,
        state,
        ...placeOf(span, ask.seq, answer?.seq ?? span.to),
        progress: stage.id === 'draw' && state === 'working' ? drawn(model, member, request.conversation) : null,
        name: nameOf(stage, state, models),
      };
    });
}

/**
 * The entry's own step, once its reply to the person is in: from the last message to the entry before the reply (the
 * request's own `seq` when this page holds none) to the reply.
 */
function replyBars(model: ActivityModel, request: Request, span: Span, entry: string): readonly StepBar[] {
  const stage = STAGES.find((s) => s.member === 'entry');
  const reply = request.reply;
  if (stage === undefined || reply === null) return [];
  const before = model.links
    .filter((l) => l.conversation === request.conversation && l.to === entry && l.seq < reply.seq)
    .map((l) => l.seq);
  return [
    {
      key: REPLY,
      stage: stage.id,
      state: 'done',
      ...placeOf(span, Math.max(request.seq, ...before), reply.seq),
      progress: null,
      name: nameOf(stage, 'done', entryModels(model, entry, request.conversation)),
    },
  ];
}

/**
 * The newest request's lanes (R1 (a), (b)): the stages' members in the stages' order, then the entry, then a member
 * with no stage; none with nothing asked. A step with no consult message has no bar: nothing marks a step that has not
 * started.
 */
export function stepLanes(model: ActivityModel): readonly StepLane[] {
  const request = model.requests.at(-1);
  if (request === undefined) return [];
  const span = spanOf(model, request);
  const members = model.agents.filter((a) => !a.entry);
  const staged = STAGES.flatMap((stage) => members.filter((a) => a.member === stage.member));
  const others = members.filter((a) => !staged.includes(a));
  const entries = model.agents.filter((a) => a.entry);
  return [...staged, ...entries, ...others].map((agent) => ({
    member: agent.member,
    colour: agent.colour,
    entry: agent.entry,
    bars: agent.entry ? replyBars(model, request, span, agent.member) : consultBars(model, request, span, agent.member),
  }));
}

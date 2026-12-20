// The director's consults of its members (docs/plans/archive/coding-team.md R12, R16, R19, R33; the lead's call, Answered 38):
// the run is one delivery, the task, held from the copy-in to the copy-out; each consult asks one member by its handle
// from that delivery and is awaited until its gather arrives, which the SDK hands the director beside the delivery in
// hand (serveAgent's `whileBusy`, coding-agent R21). One consult is in flight at a time, since the protocol asks one
// member, then acts on its answer. The director counts every consult it asks, re-asks among them, and refuses the 54th
// before posting it (R33): the run then ends `not accepted: consult budget reached`.

import type { CallRefusalReason, ConsultRequest, ConsultResponse, Delivery } from '../../../src/shared/protocol.js';

/** The most consults a run asks (R33): 53, the 54th refused before it is posted. */
export const CONSULT_BUDGET = 53;
/** R33's line for a run that reaches the budget. */
export const CONSULT_BUDGET_REACHED = 'not accepted: consult budget reached';

/** A consult the channel refused when it was asked, or whose answer is no member's answer. */
type MemberAnswer =
  | { readonly outcome: 'answered'; readonly text: string }
  | { readonly outcome: 'refused'; readonly detail: string }
  | { readonly outcome: 'passed' | 'timed_out' | 'left' | 'unanswered'; readonly detail: string };

/** The 54th consult (R33): the run ends with CONSULT_BUDGET_REACHED, nothing posted. */
export class ConsultBudgetReached extends Error {
  constructor() {
    super(CONSULT_BUDGET_REACHED);
    this.name = 'ConsultBudgetReached';
  }
}

interface ConsultsDeps {
  /** The SDK's consult from the delivery in hand (`context.consult`). */
  readonly consult: (
    request: ConsultRequest,
  ) => Promise<
    { readonly ok: true; readonly value: ConsultResponse } | { readonly ok: false; readonly reason: CallRefusalReason }
  >;
  /** The run's delivery, the task, from which every consult is asked. */
  readonly delivery: string;
  /** Each member's handle on the channel, by its team name (the roster's, at the run's start). */
  readonly handles: ReadonlyMap<string, string>;
  /** CONSULT_BUDGET unless a test names a smaller one. */
  readonly budget?: number;
}

/** One consult in flight: its call and its member's handle, and how its gather settles it. */
interface Pending {
  readonly call: string;
  readonly handle: string;
  readonly settle: (answer: MemberAnswer) => void;
}

/** The director's consults, one at a time, each awaited until its gather. */
export class Consults {
  private asked = 0;
  private pending: Pending | undefined;
  /** A gather that came before its consult's answer was read: kept by its call until then. */
  private readonly early = new Map<string, Delivery>();

  constructor(private readonly deps: ConsultsDeps) {}

  /** How many consults the run has asked, re-asks among them (R33). */
  get count(): number {
    return this.asked;
  }

  /**
   * Asks `member` `text` and resolves with its answer once its gather arrives. Throws ConsultBudgetReached, posting
   * nothing, past the budget; a member the run has no handle for, or a second consult while one is in flight, is a
   * defect of the director and throws.
   */
  async ask(member: string, text: string): Promise<MemberAnswer> {
    const handle = this.deps.handles.get(member);
    if (handle === undefined) throw new Error(`the director has no handle for the member ${member}`);
    if (this.pending !== undefined)
      throw new Error(`a consult of ${member} while one of ${this.pending.handle} is in flight`);
    if (this.asked >= (this.deps.budget ?? CONSULT_BUDGET)) throw new ConsultBudgetReached();
    this.asked += 1;
    const opened = await this.deps.consult({ delivery: this.deps.delivery, requests: [{ to: handle, text }] });
    if (!opened.ok) return { outcome: 'refused', detail: opened.reason };
    const { call } = opened.value;
    return new Promise<MemberAnswer>((resolve) => {
      this.pending = {
        call,
        handle,
        settle: (answer) => {
          this.pending = undefined;
          resolve(answer);
        },
      };
      const early = this.early.get(call);
      if (early !== undefined) {
        this.early.delete(call);
        this.gathered(early);
      }
    });
  }

  /**
   * The SDK's `whileBusy` for a gather: settles the consult in flight with its one answer and returns true; a gather of
   * a call that is not yet read is kept for it. Any other delivery is not a gather and returns false.
   */
  gathered(delivery: Delivery): boolean {
    const mark = delivery.message.call;
    if (mark?.role !== 'gather') return false;
    const pending = this.pending;
    if (pending === undefined || pending.call !== mark.id) {
      this.early.set(mark.id, delivery);
      return true;
    }
    const [answer] = mark.answers;
    if (mark.answers.length !== 1 || answer === undefined || answer.from !== pending.handle)
      throw new Error(`the gather of call ${mark.id} is not one answer from ${pending.handle}`);
    pending.settle(
      answer.outcome === 'answered'
        ? { outcome: 'answered', text: answer.text ?? '' }
        : { outcome: answer.outcome, detail: answer.reason ?? answer.detail ?? '' },
    );
    return true;
  }
}

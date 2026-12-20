// The daemon's channel allowance as a one-process twin case meets it (docs/plans/archive/model-training-team.md R25, A28;
// docs/plans/archive/film-crew.md R16, R32): the conversation's post budget, the `size` call that raises it and the channel's
// space, and the bounds a write-back into the channel or a team space is held to. Each rule is the daemon's own, and
// no more: an agent post counts one and the post past the budget is refused (`channel/index.ts`
// `enforcePostBudget`); a consult needs two posts for each addressee, its question and its answer, or is refused
// (`openCall`); `size` raises each figure to what is held and used now, the base and every unit counted, never lower
// (`agents/index.ts` `size`, `shared/allowance.ts` `sizedFigures`); a write-back is refused `space_full` when what the
// space holds, its staging folder and what it adds pass a bound (`files/index.ts` `writeLocked`). A user's message,
// or a relaunch's resume, starts a new conversation, at the daemon's budget again; the channel's bounds stay.
// Every refusal is kept, in order, so a case asserts there was none rather than assuming it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DEFAULT_CHANNEL_BOUNDS,
  sizedFigures,
  sizedProblem,
  unitCountsProblem,
  type Allowance,
  type ChannelBounds,
  type SizedFigures,
} from '../../src/shared/allowance.js';
import { MAX_AGENT_POSTS_PER_CONVERSATION } from '../../src/daemon/compose.js';
import { parseTeam } from '../../src/daemon/definitions/teams.js';

/** The posts one addressee of a consult takes: its question and its answer (`channel/index.ts` `openCall`). */
const POSTS_A_CALL = 2;

/** A team space's bounds, as its team.json declares them (model-training-team R29); `size` never raises them. */
interface SpaceBound {
  readonly name: string;
  readonly bytes: number;
  readonly entries: number;
}

const TWIN_TEAM = parseTeam(
  JSON.parse(
    readFileSync(join(import.meta.dirname, '..', '..', 'modules', 'suite_model_training', 'team.json'), 'utf8'),
  ) as unknown,
  'team.json',
  'suite_model_training',
);

function declared<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the twin's team.json declares no ${what}`);
  return value;
}

/** The twin team's allowance and spaces, as the daemon's parser reads its team.json. */
export const TWIN_ALLOWANCE: Allowance = declared(TWIN_TEAM.allowance, 'allowance');
export const TWIN_SPACES: readonly SpaceBound[] = declared(TWIN_TEAM.spaces, 'spaces');

/** What a space holds now, as the daemon's listing measures it: its regular files' bytes, and entries of every kind. */
export interface Held {
  readonly bytes: number;
  readonly entries: number;
}

/** A write-back's answer: written, or refused `space_full` as the daemon refuses it. */
export type WriteAnswer =
  { readonly ok: true } | { readonly ok: false; readonly reason: 'space_full'; readonly detail: string };

/** One channel's allowance over a case: its conversation's posts and budget, and its space's bounds. */
export class TwinAllowance {
  readonly #allowance: Allowance;
  readonly #spaces: ReadonlyMap<string, SpaceBound>;
  #conversation: string;
  #posts = 0;
  #budget = MAX_AGENT_POSTS_PER_CONVERSATION;
  #returned = 0;
  #bounds: ChannelBounds = DEFAULT_CHANNEL_BOUNDS;
  /** Every refusal, in order: `post_budget: <detail>` or `space_full: <space>: <detail>`. */
  readonly refused: string[] = [];

  constructor(props: {
    readonly allowance: Allowance;
    readonly spaces: readonly SpaceBound[];
    readonly conversation: string;
  }) {
    this.#allowance = props.allowance;
    this.#spaces = new Map(props.spaces.map((s) => [s.name, s]));
    this.#conversation = props.conversation;
  }

  /** The conversation's agent posts so far. */
  get posts(): number {
    return this.#posts;
  }

  /** The conversation's budget of agent posts. */
  get budget(): number {
    return this.#budget;
  }

  /** An agent post (an output, a reply with files, a self-delivery): refused, and thrown, once the budget is reached. */
  post(): void {
    if (this.#posts >= this.#budget)
      this.#refuse(
        `post_budget: conversation ${this.#conversation} reached its budget of ${String(this.#budget)} agent posts`,
      );
    this.#posts += 1;
  }

  /** A consult of `requests` addressees: two posts each, its question and its answer, or refused and thrown. */
  consult(requests = 1): void {
    const remaining = this.#budget - this.#posts;
    const needs = POSTS_A_CALL * requests;
    if (remaining < needs)
      this.#refuse(
        `post_budget: a call of ${String(requests)} needs ${String(needs)} of the conversation's agent posts; ${String(remaining)} remain`,
      );
    this.#posts += needs;
  }

  /** Files returned with a post: records the channel's file table keeps. */
  returned(files: number): void {
    this.#returned += files;
  }

  /**
   * `context.size({units})`: refused, raising nothing, for a unit the allowance has not or figures past the most a
   * channel is sized to; else the posts and the channel's bounds raised to what `channel` holds and what is used, the
   * base and every unit counted, none lowered. Returns the figures as the call left them.
   */
  size(units: Readonly<Record<string, number>>, channel: Held): SizedFigures {
    const problem = unitCountsProblem(this.#allowance, units);
    if (problem !== undefined) throw new Error(problem);
    const sized = sizedFigures({
      allowance: this.#allowance,
      counts: units,
      held: { posts: this.#posts, bytes: channel.bytes, entries: channel.entries, returned: this.#returned },
      current: { ...this.#bounds, posts: this.#budget },
    });
    const over = sizedProblem(sized);
    if (over !== undefined) throw new Error(over);
    this.#budget = Math.max(this.#budget, sized.posts);
    this.#bounds = {
      bytes: sized.bytes,
      entries: sized.entries,
      returned: sized.returned,
      fileBytes: sized.fileBytes,
      returnMs: this.#bounds.returnMs,
    };
    return sized;
  }

  /**
   * A write-back into `space`, `channel` or a team space by name, which holds `held` now and to which it `adds`: one
   * staging folder beside them, refused `space_full` past the space's entries or bytes.
   */
  write(space: string, held: Held, adds: Held): WriteAnswer {
    const bounds = space === 'channel' ? this.#bounds : this.#spaces.get(space);
    if (bounds === undefined) throw new Error(`twin allowance: no space ${space}`);
    const entries = held.entries + 1 + adds.entries;
    const bytes = held.bytes + adds.bytes;
    const over = [
      { figure: entries, bound: bounds.entries, unit: 'entries' },
      { figure: bytes, bound: bounds.bytes, unit: 'bytes' },
    ].find((f) => f.figure > f.bound);
    const detail =
      over === undefined
        ? null
        : `the space would hold ${String(over.figure)} ${over.unit}, over its bound of ${String(over.bound)}`;
    if (detail === null) return { ok: true };
    this.refused.push(`space_full: ${space}: ${detail}`);
    return { ok: false, reason: 'space_full', detail };
  }

  /** A user's message or a relaunch's resume: a new conversation, at the daemon's budget; the channel's bounds kept. */
  newConversation(conversation: string): void {
    this.#conversation = conversation;
    this.#posts = 0;
    this.#budget = MAX_AGENT_POSTS_PER_CONVERSATION;
  }

  #refuse(detail: string): never {
    this.refused.push(detail);
    throw new Error(detail);
  }
}

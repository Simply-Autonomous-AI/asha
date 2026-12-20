// Each agent's colour in the portal (docs/plans/archive/portal-agent-activity.md R2): one of portal.css's AGENT_COLOURS custom
// properties, `--agent-0` … `--agent-11`, given to each member of a channel — the handle less its trailing `-<n>`, so
// `director-1` and `director-2` share one — by one AgentColours the page makes at its composition root (app.ts) and
// hands to every view that draws an agent: the watch thread, the Send view and the scene's robots. On one channel, two
// members get two colours until the channel has had more members than the palette holds; then the indexes wrap, and
// the handle's text, always drawn beside the colour, tells them apart.

import { byCodeUnit } from '../shared/order.js';

/** How many colours portal.css's palette holds: `--agent-0` to `--agent-11`. */
export const AGENT_COLOURS = 12;

/** The character codes of `0` and `9`. */
const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;

/** A text's UTF-16 code units, in order (a handle is ASCII: one unit a character). */
function codes(text: string): number[] {
  return Array.from({ length: text.length }, (_, i) => text.charCodeAt(i));
}

/** A handle's member: the handle less a trailing `-<digits>` (`director-12` → `director`); a handle without one, whole. */
export function agentMember(handle: string): string {
  const dash = handle.lastIndexOf('-');
  const suffix = handle.slice(dash + 1);
  const numbered = dash > 0 && suffix !== '' && codes(suffix).every((c) => c >= DIGIT_0 && c <= DIGIT_9);
  return numbered ? handle.slice(0, dash) : handle;
}

/**
 * The page's one allocator of agents' colours (R2), per channel. A member's index is fixed the first time the page sees
 * it on that channel — by `seed`, or by `of` — and never changes while the page lives: each new member takes the next
 * index, wrapping at AGENT_COLOURS. Channels are independent.
 */
export class AgentColours {
  /** Each channel's members, by the index each was given. */
  private readonly channels = new Map<string, Map<string, number>>();

  /**
   * Gives each member of `handles` not yet seen on `channel` the next index, in the code-unit order of the members'
   * names — the order the watch stream's `watching` roster already has (Channel.handles) — so a roster gets the same
   * colours whatever order its agents came online or spoke in, and on every reload of the page.
   */
  seed(channel: string, handles: readonly string[]): void {
    const members = [...new Set(handles.map(agentMember))].sort(byCodeUnit);
    for (const member of members) this.index(channel, member);
  }

  /** The palette index of `handle`'s member on `channel`: the one it was given, or, first seen here, the next. */
  of(channel: string, handle: string): number {
    return this.index(channel, agentMember(handle));
  }

  private index(channel: string, member: string): number {
    let members = this.channels.get(channel);
    if (members === undefined) {
      members = new Map();
      this.channels.set(channel, members);
    }
    const given = members.get(member);
    if (given !== undefined) return given;
    const next = members.size % AGENT_COLOURS;
    members.set(member, next);
    return next;
  }
}

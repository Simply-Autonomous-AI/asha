// A message's default addressee (docs/plans/archive/team-default-recipient.md R3–R7): the entry member its team declares in
// team.json, worked out from the agents online on the channel. One function, so the CLI and the portal agree on it.
// It never guesses (AGENTS.md): it names an agent only when one team is online and declares that agent its entry.

import { byCodeUnit } from './order.js';

/**
 * The whole channel: the value a team's `entry` names when its default is everyone, the CLI's `to=everyone` and the
 * portal's "everyone" choice. No agent handle can equal it: a handle is always `<base>-<n>`.
 */
export const EVERYONE = 'everyone';

/** One agent online on the channel, as the telemetry answer lists it (AgentTelemetry). */
export interface RecipientCandidate {
  readonly handle: string;
  /** Its team's id; null for an agent launched alone. */
  readonly team: string | null;
  /** Its team's declared entry, a member's name or EVERYONE; null for an agent launched alone. */
  readonly teamEntry: string | null;
  /** It is its team's entry member. */
  readonly entry: boolean;
}

/** What a message that names no addressee is sent to. */
export type DefaultRecipient =
  /** Everyone on the channel: no team is online, or the one team online declares EVERYONE (R4). */
  | { readonly kind: 'everyone' }
  /** The one team online's entry member (R3). */
  | { readonly kind: 'agent'; readonly handle: string; readonly team: string }
  /** The one team online declares a member its entry and no agent online is it (R6). */
  | { readonly kind: 'absent'; readonly team: string; readonly entry: string }
  /** More than one candidate (R5): each team's entry handle (or EVERYONE) and each agent launched alone, sorted. */
  | { readonly kind: 'ambiguous'; readonly choices: readonly string[] };

/** The `to=` a team's entry is reached by, in a refusal's list of choices: its entry handles, or EVERYONE. */
function teamChoices(team: string, agents: readonly RecipientCandidate[]): string[] {
  const own = agents.filter((a) => a.team === team);
  if (own.some((a) => a.teamEntry === EVERYONE)) return [EVERYONE];
  return own.filter((a) => a.entry).map((a) => a.handle);
}

/** The default addressee of a message on a channel whose online agents are `agents` (R3–R6). */
export function defaultRecipient(agents: readonly RecipientCandidate[]): DefaultRecipient {
  const teams = [...new Set(agents.flatMap((a) => (a.team === null ? [] : [a.team])))].sort(byCodeUnit);
  const alone = agents.filter((a) => a.team === null).map((a) => a.handle);
  if (teams.length === 0) return { kind: 'everyone' };
  const [team] = teams;
  if (teams.length === 1 && team !== undefined && alone.length === 0) {
    const own = agents.filter((a) => a.team === team);
    const declared = own[0]?.teamEntry ?? null;
    if (declared === null) throw new Error(`team ${team}'s agents carry no entry: a daemon defect`);
    if (declared === EVERYONE) return { kind: 'everyone' };
    const entries = own.filter((a) => a.entry).map((a) => a.handle);
    const [only] = entries;
    if (entries.length === 1 && only !== undefined) return { kind: 'agent', handle: only, team };
    if (entries.length === 0) return { kind: 'absent', team, entry: declared };
    return { kind: 'ambiguous', choices: entries.toSorted(byCodeUnit) };
  }
  const choices = new Set([...teams.flatMap((t) => teamChoices(t, agents)), ...alone]);
  return { kind: 'ambiguous', choices: [...choices].sort(byCodeUnit) };
}

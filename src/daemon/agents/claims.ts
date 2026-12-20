// What the teams launched onto a channel gave it (docs/plans/archive/film-crew.md R32, R29a): an allowance, the member a
// relaunch resumes. Each launch of a team that declares one holds a claim, and the channel's is the first still held —
// so a launch that fails gives back its own claim and nothing a later launch relies on, as a channel's persistence is
// held by count (the supervisor's `persistHolds`). A whole launch keeps its claim until the channel stops.

/** The claims of every channel, by the launch that made each. `C` is the channel, `L` a launch, `T` what is claimed. */
export class ChannelClaims<C extends object, L extends object, T> {
  private readonly claims = new Map<C, Map<L, T>>();

  /** The channel's: the first claim still held, or undefined when no launch holds one. */
  of(channel: C): T | undefined {
    // A channel's map is never empty — its last claim given back removes it — so its first value is there.
    return this.claims.get(channel)?.values().next().value;
  }

  /** `launch` claims `value` for the channel. True when it is the channel's only claim: the channel had none. */
  claim(channel: C, launch: L, value: T): boolean {
    let held = this.claims.get(channel);
    if (held === undefined) {
      held = new Map();
      this.claims.set(channel, held);
    }
    held.set(launch, value);
    return held.size === 1;
  }

  /** `launch` gives its claim back: it failed. True when it held one and the channel now has none. */
  release(channel: C, launch: L): boolean {
    const held = this.claims.get(channel);
    if (held?.delete(launch) !== true || held.size > 0) return false;
    this.claims.delete(channel);
    return true;
  }

  /** Every claim of each channel `matches` goes: the channel stopped. */
  forget(matches: (channel: C) => boolean): void {
    for (const channel of [...this.claims.keys()]) if (matches(channel)) this.claims.delete(channel);
  }
}

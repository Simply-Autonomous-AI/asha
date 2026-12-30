// A clock whose timers run only when a test moves it, each timer's work let finish before the next: the one the usage
// sampler, its façade and the relay's grant event are tested on.

/** Lets the promises a timer's work started finish: five turns of the event loop. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

export class FakeClock {
  /** The monotonic clock, in ms. */
  at = 0;
  /** The wall clock at the monotonic clock's 0. */
  wall = 1_700_000_000_000;
  /** The next timer scheduled fires this many ms late (or early, negative): then it is cleared. */
  lateNext = 0;
  private timers: { at: number; run: () => void; cancelled: boolean }[] = [];

  readonly now = (): number => this.wall + this.at;
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    const timer = { at: this.at + ms + this.lateNext, run, cancelled: false };
    this.lateNext = 0;
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };

  /** Moves the clock `ms` on, firing each due timer in its turn. */
  async advance(ms: number): Promise<void> {
    await settle();
    const until = this.at + ms;
    for (;;) {
      this.timers = this.timers.filter((each) => !each.cancelled);
      const due = this.timers.filter((each) => each.at <= until).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((each) => each !== due);
      this.at = due.at;
      due.run();
      await settle();
    }
    this.at = until;
    await settle();
  }

  /** The timers still waiting. */
  pending(): number {
    return this.timers.filter((each) => !each.cancelled).length;
  }
}

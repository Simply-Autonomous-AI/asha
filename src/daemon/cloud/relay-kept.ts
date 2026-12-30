// The sealed frames a live session keeps, so one the page never received can be published again (the web plan
// live-resilience R16 to R22; docs/architecture/cloud-relay.md, An event lost on the way). AppSync was seen to accept
// events and not deliver them to a page subscribed on a working connection (Beta, 2026-12-11), and promises no delivery.
//
// What is kept is the envelope as it was published, its counter in the clear: a repeat is those bytes and nothing is
// ever sealed twice under one counter. It is in memory alone, a session's own, let go with it, and never logged.

/** The most frames kept: as many as the page's window still takes (its REPLAY_WINDOW). */
const KEPT_FRAMES = 64;
/** The most their envelopes may hold together, a session: eight sessions keep 8 MiB at most. */
const KEPT_BYTES = 1_048_576;
/**
 * The most times one frame is published again: the page asks for a counter once and for what followed one perhaps once
 * or twice more, so a page that asks over and over cannot multiply what its session publishes by more than this.
 */
const REPEATS_MOST = 3;
/**
 * What is relayed of the channels, the files and an application's own API: let go when the channels are turned off
 * (`channelsOff`), since an answer of the API is as much an application's content as a channel's event is.
 */
const CHANNEL_FRAMES: ReadonlySet<string> = new Set([
  'ch_reply',
  'ch_list',
  'ch_event',
  'ch_delta',
  'file_info',
  'api_res',
  'api_end',
]);

interface Kept {
  readonly kind: string;
  readonly event: string;
  repeats: number;
  /** Whether its newest copy still waits for AppSync's answer, and whether the page named it meanwhile. */
  going: boolean;
  named: boolean;
}

export class KeptFrames {
  private readonly frames = new Map<number, Kept>();
  private bytes = 0;

  /** Keeps the envelope of counter `n`, the newest, and lets the oldest go past either bound. */
  keep(n: number, kind: string, event: string): void {
    this.frames.set(n, { kind, event, repeats: 0, going: true, named: false });
    this.bytes += event.length;
    for (const [oldest, held] of this.frames) {
      if (this.frames.size <= KEPT_FRAMES && this.bytes <= KEPT_BYTES) return;
      this.drop(oldest, held);
    }
  }

  private drop(n: number, held: Kept): void {
    this.frames.delete(n);
    this.bytes -= held.event.length;
  }

  /**
   * The channels were turned off: nothing of one, nor of a file, leaves after that, on whatever path (the security
   * review of 2026-11-30, M2), so none of it is kept to be sent again.
   */
  channelsOff(): void {
    this.letGo(CHANNEL_FRAMES);
  }

  /**
   * Every kept frame of these kinds may no longer be sent (fleet-readings R23): each is let go at once, so an `again`
   * naming one is refused as for any frame no longer kept.
   */
  letGo(kinds: ReadonlySet<string>): void {
    for (const [n, held] of this.frames) if (kinds.has(held.kind)) this.drop(n, held);
  }

  /**
   * AppSync answered for these events, or they were given up: each may be published again from now. Answers the counters
   * the page named while theirs were on the way, to be published again now.
   */
  settle(events: readonly string[]): readonly number[] {
    return [...this.frames].flatMap(([n, held]) => {
      if (!events.includes(held.event)) return [];
      const named = held.named;
      held.going = false;
      held.named = false;
      return named ? [n] : [];
    });
  }

  /**
   * What can be done for a page that names counter `n`: `now`, publish it again; `waiting`, AppSync has not answered for
   * its newest copy, which may be only slow, so `settle` answers it; `refused`, not kept, or published again often enough.
   */
  name(n: number): 'now' | 'waiting' | 'refused' {
    const held = this.frames.get(n);
    if (held === undefined || held.repeats >= REPEATS_MOST) return 'refused';
    if (!held.going) return 'now';
    held.named = true;
    return 'waiting';
  }

  /** The envelope of counter `n` to publish again, counted and on its way. */
  again(n: number): string {
    const held = this.frames.get(n);
    if (held === undefined) throw new Error(`frame ${String(n)} is published again and not kept`);
    held.repeats += 1;
    held.going = true;
    return held.event;
  }

  /** The counters after `n` that can be published again now, in order: one still on its way is not lost. */
  after(n: number): readonly number[] {
    return [...this.frames]
      .filter(([each, held]) => each > n && !held.going && held.repeats < REPEATS_MOST)
      .map(([each]) => each);
  }

  /** The oldest and newest counters kept, or null with none. */
  get span(): { readonly oldest: number | null; readonly newest: number | null } {
    const kept = [...this.frames.keys()];
    return { oldest: kept[0] ?? null, newest: kept.at(-1) ?? null };
  }

  clear(): void {
    this.frames.clear();
    this.bytes = 0;
  }
}

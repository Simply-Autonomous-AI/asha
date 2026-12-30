// The recent resource points the server keeps for its console sessions (plan fleet-readings R4 and R5): a bounded
// window store in the daemon's memory alone. It imports no file-system module and nothing it holds is ever written, logged
// or sent in a check-in; a restart starts it empty.

/** The most points kept (R4). */
export const POINTS_MOST = 60;
/** A point whose `end` is more than this many milliseconds old is not returned and is removed (R4). */
export const POINT_AGE_MOST_MS = 900_000;

/**
 * What a binding allows (R5): `report` (telemetry on and the usage agreement agreed for the bound host id) and `held`
 * (the agreement is text 5 or later), for the bound host id. `null` is no binding.
 */
export interface Grant {
  readonly hostId: string;
  readonly report: boolean;
  readonly held: boolean;
}

/** One closed window's figures and nothing else (R3); `epoch` is the grant's it was measured under. */
export interface Point {
  readonly start: number;
  readonly end: number;
  readonly at: number;
  readonly epoch: number;
  readonly cpuCores?: number;
  readonly cpuPercent?: number;
  readonly gpuPercent?: number;
  readonly memUsed?: number;
  readonly memTotal?: number;
}

/** How many points a grant keeps: none unless it may report, one unless it holds text 5 or later, then 60 (R4). */
export function capacityFor(grant: Grant | null): number {
  if (grant === null || !grant.report) return 0;
  return grant.held ? POINTS_MOST : 1;
}

function sameGrant(a: Grant | null, b: Grant | null): boolean {
  if (a === null || b === null) return a === b;
  return a.hostId === b.hostId && a.report === b.report && a.held === b.held;
}

export class RecentPoints {
  private points: Point[] = [];
  private grant: Grant | null = null;
  private current = 0;

  constructor(private readonly now: () => number) {}

  /** The current grant's epoch: a window takes it when it starts, and its point is kept only if it is still current. */
  get epoch(): number {
    return this.current;
  }

  /**
   * Reads the grant. When any part differs from the last reading every kept point is dropped and the epoch advances,
   * so a window begun earlier cannot be inserted; returns whether it differed (R5).
   */
  setGrant(grant: Grant | null): boolean {
    if (sameGrant(this.grant, grant)) return false;
    this.grant = grant === null ? null : { ...grant };
    this.current += 1;
    this.points = [];
    return true;
  }

  /**
   * Keeps a copy of a closed window's point, the newest, and lets the oldest go past the grant's capacity. A point of an
   * earlier epoch is refused, so is one already older than the age bound, and so is any under a grant that keeps none;
   * returns whether it was kept.
   */
  insert(point: Point): boolean {
    const now = this.now();
    this.expire(now);
    if (point.epoch !== this.current) return false;
    if (now - point.end > POINT_AGE_MOST_MS) return false;
    const room = capacityFor(this.grant);
    if (room === 0) return false;
    this.points.push(Object.freeze({ ...point }));
    if (this.points.length > room) this.points = this.points.slice(this.points.length - room);
    return true;
  }

  /** The kept points, oldest first, only those of the current epoch and not older than the bound. */
  all(): readonly Point[] {
    this.expire(this.now());
    return this.points.filter((p) => p.epoch === this.current);
  }

  /** The newest kept point of the current epoch, or `undefined`. */
  newest(): Point | undefined {
    return this.all().at(-1);
  }

  /**
   * Empties the store (the relay's stop, R5) and advances the epoch, so a window in progress at the stop yields no
   * point; the grant stays as read.
   */
  clear(): void {
    this.current += 1;
    this.points = [];
  }

  private expire(now: number): void {
    this.points = this.points.filter((p) => now - p.end <= POINT_AGE_MOST_MS);
  }
}

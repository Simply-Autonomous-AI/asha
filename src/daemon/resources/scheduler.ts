// The one resource scheduler (docs/plans/archive/resource-scheduler.md R2, R3, R5–R8, R37): every start asks it first; it
// answers from a reading taken for that decision, one decision at a time in arrival order, and refuses what does not
// fit — after stopping asha's own idle holders when that alone makes it fit — waiting for nothing. It signals no
// process: an eviction is asked of the server that started the holder (`Evictable`).

import { present } from '../../shared/assert-present.js';
import type { JobRecord } from '../jobs/record.js';
import type { Logger } from '../log.js';
import { SYSTEM_MEMORY_GIB } from '../modules/ladder.js';
import {
  COLIMA_LIST,
  BYTES_PER_GIB,
  measuredFreeGiB,
  type ManagedMemoryReading,
  type ManagedProcessSample,
  type MemoryReader,
  type MemoryReading,
  ReadFailed,
  type VmProcesses,
} from './reader.js';
import { processKey, type Tenant, type TenantMatcher, TenantsUnreadable } from './tenants.js';

/** How long a request may wait for the decisions ahead of it (R6). */
const DECISION_WAIT_MS = 60_000;
/**
 * How long a released holder's memory is waited for (the settle after a stop): macOS returns a stopped process's pages
 * after its exit is seen, so a reading taken at once can lack them. The probe of 2026-12-01 read a DeepSeek server's
 * 294.5 GiB 150 GiB short 0.2 s after its stop and whole 1.2 s or more after
 * (evals/probes/model-training-2026-12-01/records/rerun3/model-server.jsonl); 10,000 ms is that 1.2 s eight times over.
 */
const SETTLE_MS = 10_000;
/** The interval between readings while a decision waits for released memory. */
const SETTLE_POLL_MS = 250;
/**
 * A released holder has settled once the memory measured available, having risen since its release, has risen no
 * further for this long: what it held is back, whether or not it was all it was counted at.
 */
const SETTLE_FLAT_MS = 1_000;
/** A rise of the measured figure smaller than this is noise, not memory coming back. */
const SETTLE_RISE_GIB = 0.1;
/** The sampling loop's interval while anything is held (R3). */
const SAMPLE_INTERVAL_MS = 5_000;
/** A foreign process is claimed from this RSS (R3). */
const FOREIGN_CLAIM_FROM_GIB = 1;
/** Tenths of a GiB: every figure is rounded down to one decimal (R2). */
const TENTHS = 10;
/**
 * The decimals of tenths kept before the floor: RSS is read in whole KiB, so a sum of several processes' sizes can
 * land a few KiB under a tenth it equals (22.7999992 for 22.8); three decimals of a tenth, about 100 KiB, absorb that.
 */
const NOISE_DECIMALS = 3;

type HolderKind = 'model' | 'environment' | 'job';
/** A job holder's name is `job <id>` (AdmitRequest). */
const JOB_NAME_PREFIX = 'job ';

export interface AdmitRequest {
  readonly kind: HolderKind;
  /** A catalogue id, or "job <id>/<path>" for a run's file (R39); "<pack>/<env>"; "job <id>". */
  readonly name: string;
  /** A job's is its peak plus its floor. */
  readonly needGiB: number;
  /** A job whose command declares `gpu: true` (R12): its pack and command, for the GPU's holder. */
  readonly gpu?: { readonly pack: string; readonly command: string };
  /**
   * `false` for a remote caller's start (the web plan cloud-connect-inference, R40): no idle holder is stopped for it,
   * and one that does not fit as measured is refused as any no-fit is. Absent, idle holders may be evicted (R8).
   */
  readonly evict?: false;
}

export interface Refusal {
  readonly ok: false;
  readonly reason: 'insufficient_resources';
  readonly detail: string;
}

export type Admission = { readonly ok: true; readonly holder: HolderHandle } | Refusal;

/**
 * A laddered call's rung, held (R6, R11): `done` once the call has ended, `completed` when its server answered it, so
 * that the holder keeps the rung its server last completed. Idempotent.
 */
export type Resized = { readonly ok: true; readonly done: (completed: boolean) => void } | Refusal;

export interface HolderHandle {
  /** The job's or server's own pid, never the watch's. */
  setProcess(pid: number, startedAt: string): void;
  /**
   * A laddered call (R11): admits the difference when `needGiB` is larger than the holder is, and holds the rung until
   * its `done`: the holder is the largest of its admission, the rungs in flight and the rung its server last completed.
   */
  resize(needGiB: number): Promise<Resized>;
  /** A lease or a call in flight: an in-use holder is never evicted. A holder is in use from its admission. */
  inUse(busy: boolean): void;
  /** Last used, for eviction order. */
  touch(): void;
  /** Asked to stop, exit not yet seen (R37). */
  stopping(): void;
  /** Idempotent; only once the exit is seen. */
  release(): void;
}

/** Implemented by the model server (`unloadNow`) and the host environment's server (`stopIdleNow`). */
export interface Evictable {
  /** False if it was in use or its exit was not seen; bounded 15,000 / 10,000 ms by its implementer. */
  evict(name: string): Promise<boolean>;
}

type HolderState = 'in use' | 'idle' | 'stopping';

export interface FreeMemory {
  /** The smaller of the two, one decimal, rounded down. */
  readonly freeGiB: number;
  /** (a) */
  readonly accountingGiB: number;
  /** (b) */
  readonly measuredGiB: number;
  readonly terms: {
    readonly machineGiB: number;
    readonly systemGiB: typeof SYSTEM_MEMORY_GIB;
    readonly colimaGiB: number;
    readonly otherVmsGiB: number;
    readonly holders: readonly {
      readonly kind: HolderKind;
      readonly name: string;
      readonly GiB: number;
      readonly state: HolderState;
    }[];
    /** A tenant's name, or the process's ucomm; largest first. */
    readonly foreign: readonly { readonly name: string; readonly GiB: number }[];
    readonly wiredGiB: number;
    readonly anonymousGiB: number;
    readonly compressorGiB: number;
  };
}

export interface ResourcesView {
  /** Null until the first reading. */
  readonly free: FreeMemory | null;
  readonly gpu: { readonly job: string; readonly pack: string; readonly command: string } | null;
  readonly jobs: readonly {
    readonly id: string;
    readonly channel: string;
    readonly command: string;
    readonly state: string;
    readonly attempt: number;
    readonly progress: { readonly step: number; readonly of: number } | null;
  }[];
}

export interface ResourceSchedulerProps {
  readonly reader: MemoryReader;
  readonly vmProcesses: VmProcesses;
  /** The colima allocations (asha-vm R10): asha's VM's and every other running profile's, in GiB. */
  readonly vmAllocations: () => Promise<{ readonly allocatedGiB: number; readonly otherVmsGiB: number }>;
  /** The declared tenants, read and validated at every decision (R4); throws TenantsUnreadable. */
  readonly tenants: () => Promise<readonly Tenant[]>;
  readonly tenantMatcher: TenantMatcher;
  /** The servers that stop a holder of each kind at once (R8). */
  readonly evictors: Readonly<Record<'model' | 'environment', Evictable>>;
  /** The daemon's own pid: it and its descendants are never foreign (R3). */
  readonly daemonPid: number;
  /** The monotonic clock, in ms. */
  readonly now: () => number;
  readonly logger: Logger;
}

/** A process's resident bytes: its `ps` KiB, whole. */
function bytesOf(process: ManagedProcessSample): number {
  return Math.round(process.rssGiB * BYTES_PER_GIB);
}

function use(process: ManagedProcessSample): ProcessUse {
  return { pid: process.pid, bytes: bytesOf(process) };
}

/** `n` GiB rounded down to one decimal, KiB and float noise fixed away first. */
export function floorTenth(n: number): number {
  return Math.floor(Number((n * TENTHS).toFixed(NOISE_DECIMALS))) / TENTHS;
}

/** A figure as a detail or the view prints it: one decimal, rounded down, its trailing ".0" kept. */
function gib(n: number): string {
  return floorTenth(n).toFixed(1);
}

/**
 * Which idle holders to stop so that `needGiB` fits (R8): least recently used first until it fits, then, from the most
 * recently used of those chosen, each one without which it still fits is kept. None when even all would not do.
 * `idle` is sorted least recently used first.
 */
export function chooseEvictions<T extends { readonly GiB: number }>(
  idle: readonly T[],
  freeGiB: number,
  needGiB: number,
): T[] {
  const chosen: T[] = [];
  let room = freeGiB;
  for (const holder of idle) {
    if (room >= needGiB) break;
    chosen.push(holder);
    room += holder.GiB;
  }
  if (room < needGiB) return [];
  for (const holder of [...chosen].reverse()) {
    if (room - holder.GiB >= needGiB) {
      chosen.splice(chosen.indexOf(holder), 1);
      room -= holder.GiB;
    }
  }
  return chosen;
}

/** One holder: what it promised, its process once named, the most that process has been seen to hold. */
class Holder implements HolderHandle {
  pid: number | undefined;
  startedAt: string | undefined;
  peakRssGiB = 0;
  rssNowGiB = 0;
  /**
   * In use from its admission (R6): a server still loading is never evicted, so its memory is never granted to
   * another; its caller marks it idle once nothing holds it.
   */
  busy = true;
  isStopping = false;
  released = false;
  /** R12: the job's pack and command when it holds the GPU. */
  gpu: { readonly pack: string; readonly command: string } | undefined;

  /** The rungs of the laddered calls in flight (R11), one entry a call. */
  private readonly rungs: number[] = [];
  /** The rung its server last completed (R6, the film crew's R33); 0 before any. */
  private completedGiB = 0;

  constructor(
    readonly kind: HolderKind,
    readonly name: string,
    private readonly admittedGiB: number,
    public lastUsed: number,
    private readonly scheduler: Scheduler,
  ) {}

  /** What it is held at (R6): the largest of its admission, the rungs in flight and the rung last completed. */
  get promiseGiB(): number {
    return Math.max(this.admittedGiB, this.completedGiB, ...this.rungs);
  }

  /** Holds a rung admitted for a call until the call's end (R11). */
  carry(needGiB: number): (completed: boolean) => void {
    this.rungs.push(needGiB);
    let ended = false;
    return (completed) => {
      if (ended) return;
      ended = true;
      this.rungs.splice(this.rungs.indexOf(needGiB), 1);
      if (completed) this.completedGiB = needGiB;
    };
  }

  /** What (a) counts it at: the larger of its promise and the most its process has held (R2, R37). */
  get countedGiB(): number {
    return Math.max(this.promiseGiB, this.peakRssGiB);
  }

  get state(): HolderState {
    if (this.isStopping) return 'stopping';
    return this.busy ? 'in use' : 'idle';
  }

  setProcess(pid: number, startedAt: string): void {
    this.pid = pid;
    this.startedAt = startedAt;
  }

  resize(needGiB: number): Promise<Resized> {
    return this.scheduler.resize(this, needGiB);
  }

  inUse(busy: boolean): void {
    // The end of a use is its last use: eviction's order counts from it.
    if (this.busy && !busy) this.lastUsed = this.scheduler.now();
    this.busy = busy;
  }

  touch(): void {
    this.lastUsed = this.scheduler.now();
  }

  stopping(): void {
    this.isStopping = true;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.scheduler.drop(this);
  }
}

/** A request waiting its turn: what it is, how it is decided, and how it is answered. */
interface Pending {
  readonly what: string;
  /** `open` is false once the request has been answered: its decision then grants nothing. */
  readonly decide: (open: () => boolean) => Promise<{ readonly ok: true } | Refusal>;
  readonly answer: (outcome: { readonly ok: true } | Refusal) => void;
  readonly fail: (error: Error) => void;
  /** Whether it has been answered: by its decision, or by its bound. */
  answered: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * A released holder whose memory may still be coming back: its name, the GiB it was counted at, until when it is
 * waited for, and the memory measured available (wired, anonymous and compressor pages only, no holder's promise) at
 * the last reading before its release (`base`; the first after it when none was taken before) and at most since.
 */
interface Settling {
  readonly name: string;
  readonly GiB: number;
  readonly until: number;
  base: number | undefined;
  high: number | undefined;
  highAt: number;
}

/** A reading's memory measured available, before any holder's unfilled promise is taken from it. */
function availableGiB(free: FreeMemory): number {
  const { terms } = free;
  return measuredFreeGiB({
    totalGiB: terms.machineGiB,
    wiredGiB: terms.wiredGiB,
    anonymousGiB: terms.anonymousGiB,
    compressorGiB: terms.compressorGiB,
  });
}

/** What of a settling holder's GiB has not yet come back, by the memory measured available now. */
function stillReturningGiB(s: Settling, availableNowGiB: number): number {
  const risen = availableNowGiB - (s.base ?? availableNowGiB);
  return Math.min(s.GiB, Math.max(0, s.GiB - risen));
}

/** One reading's figures, or why there are none. */
type Measured = { readonly ok: true; readonly free: FreeMemory } | Refusal;

/**
 * The memory free beside a running job (R21): the smaller of R2's (a) with every holder counted at its process's RSS
 * now in place of its promise, and R2's (b) without the holders' unfilled promises; each rounded down to one decimal.
 */
export interface BesideFree {
  readonly ok: true;
  readonly freeGiB: number;
  readonly accountingGiB: number;
  readonly measuredGiB: number;
  /** The foreign claims, largest first: a tenant's name or the process's ucomm, and its GiB (R33's form). */
  readonly foreign: readonly { readonly name: string; readonly GiB: number }[];
}

/** One reading's parts, as {@link Scheduler.read} takes them. */
interface ReadParts {
  readonly reading: MemoryReading;
  readonly allocations: { readonly allocatedGiB: number; readonly otherVmsGiB: number };
  readonly foreign: readonly { readonly name: string; readonly GiB: number }[];
}

interface ResourceScheduler {
  /** One at a time, in arrival order; answers within 60,000 ms of arrival. */
  admit(request: AdmitRequest): Promise<Admission>;
  /** A launch's question (R9): may evict, holds nothing. */
  check(what: string, needGiB: number): Promise<{ readonly ok: true } | Refusal>;
  /** Whether a holder of `name` is held now (R9: a launch asks only for what it would newly hold). */
  holding(name: string): boolean;
  /** What the holder of `name` is held at now, GiB; 0 when none is held (R11's `fitsNow`). */
  heldGiB(name: string): number;
  /** R2's figure from a reading taken now. */
  free(): Promise<FreeMemory>;
  /**
   * R21's figure from a reading taken now, for a job's watchdog (the lead's implementation call, 2026-11-26: the
   * interface carries what R21 defines; the owner may overrule).
   */
  freeBeside(): Promise<BesideFree | Refusal>;
  /** The last reading's view; takes none. */
  snapshot(): ResourcesView;
  /** One reading of who holds the memory, managed-only unless `programs` asks for external rows (R19, R21, R22). */
  memoryParts(wanted?: MemoryPartsWanted): Promise<MemoryParts>;
  /** Ends the sampling loop. */
  stop(): Promise<void>;
}

/** A process's resident bytes in a reading, by its pid (fleet-readings R19). */
export interface ProcessUse {
  readonly pid: number;
  readonly bytes: number;
}

/** An external process's executable's base name and resident bytes (fleet-readings R21); `name` is a process's own text. */
interface ProgramProcess {
  readonly name: string;
  readonly bytes: number;
}

/** What a `Scheduler.memoryParts` reading needs (R19, R21, R22): external program rows and their name probe only for `programs`. */
export interface MemoryPartsWanted {
  readonly programs: boolean;
}

/**
 * One reading of who holds the memory, as {@link Scheduler.memoryParts} takes it. A part that could not be read is
 * absent, never zero and never a promise standing in for a resident figure (R19). `others` is absent on a managed-only
 * reading (R22).
 */
export interface MemoryParts {
  /** What each model holder's process holds: a pid two holders name is listed twice, for the reader to count once. */
  readonly models?: readonly ProcessUse[];
  /** The processes of asha's own colima profile's VM, containers included. */
  readonly vm?: readonly ProcessUse[];
  /** The daemon and its other descendants: not a model holder's process, not the VM's. */
  readonly server?: readonly ProcessUse[];
  /** Every process that is not the daemon, a descendant, a model holder's or asha's VM, in the reading's order. */
  readonly others?: readonly ProgramProcess[];
}

/** The refusal of R7's form, and of R1's, R4's and R6's. */
function refusal(detail: string): Refusal {
  return { ok: false, reason: 'insufficient_resources', detail: `insufficient resources: ${detail}` };
}

export class Scheduler implements ResourceScheduler {
  private readonly holders: Holder[] = [];
  private readonly queue: Pending[] = [];
  private deciding: Pending | undefined;
  /** The most each foreign process has been seen to hold, by pid and start time (R3). */
  private readonly foreignPeaks = new Map<string, number>();
  /** The holders released in the last SETTLE_MS, whose memory a reading may not yet show (the settle after a stop). */
  private settling: Settling[] = [];
  private last: FreeMemory | null = null;
  private sampler: ReturnType<typeof setInterval> | undefined;
  private sampling = false;

  constructor(private readonly props: ResourceSchedulerProps) {}

  now(): number {
    return this.props.now();
  }

  async admit(request: AdmitRequest): Promise<Admission> {
    let holder: Holder | undefined;
    const outcome = await this.enqueue(request.name, (open) => {
      // R12: decided in its turn, before any reading; a GPU job's holder keeps the GPU until it is released.
      const gpuHeld = request.gpu === undefined ? undefined : this.holders.find((h) => h.gpu !== undefined);
      if (gpuHeld !== undefined) {
        const by = present(gpuHeld.gpu, 'the GPU holder');
        return Promise.resolve(
          this.refused(
            request.name,
            request.needGiB,
            null,
            refusal(`the GPU is held by ${gpuHeld.name} (${by.pack}/${by.command})`),
          ),
        );
      }
      return this.decide(request.name, request.needGiB, open, request.evict !== false, (free) => {
        holder = new Holder(request.kind, request.name, request.needGiB, this.now(), this);
        holder.gpu = request.gpu;
        this.holders.push(holder);
        this.props.logger.info('resources.admitted', {
          kind: request.kind,
          name: request.name,
          GiB: request.needGiB,
          freeGiB: free,
        });
        this.startSampling();
      });
    });
    if (!outcome.ok) return outcome;
    return { ok: true, holder: present(holder, 'the admitted holder') };
  }

  check(what: string, needGiB: number): Promise<{ readonly ok: true } | Refusal> {
    return this.enqueue(what, (open) => this.decide(what, needGiB, open, true, () => undefined));
  }

  holding(name: string): boolean {
    return this.holders.some((h) => h.name === name);
  }

  heldGiB(name: string): number {
    return this.holders.find((h) => h.name === name)?.promiseGiB ?? 0;
  }

  async free(): Promise<FreeMemory> {
    const measured = await this.measure();
    if (!measured.ok) throw new Error(measured.detail);
    return measured.free;
  }

  snapshot(): ResourcesView {
    const held = this.holders.find((h) => h.gpu !== undefined);
    const gpu =
      held?.gpu === undefined
        ? null
        : { job: held.name.slice(JOB_NAME_PREFIX.length), pack: held.gpu.pack, command: held.gpu.command };
    return { free: this.last, gpu, jobs: [] };
  }

  stop(): Promise<void> {
    clearInterval(this.sampler);
    this.sampler = undefined;
    return Promise.resolve();
  }

  /**
   * R11: a rung held once the difference between it and the holder is admitted; one no larger is held at once. The
   * difference is taken when the decision is made, not when it is asked, so that of two calls in flight together the
   * second never lowers the holder below the first (the short review's R1-RELIABILITY-001).
   */
  async resize(holder: Holder, needGiB: number): Promise<Resized> {
    if (needGiB <= holder.promiseGiB) return { ok: true, done: holder.carry(needGiB) };
    let done: ((completed: boolean) => void) | undefined;
    const outcome = await this.enqueue(holder.name, (open) => {
      const gapGiB = needGiB - holder.promiseGiB;
      if (gapGiB <= 0) {
        if (open()) done = holder.carry(needGiB);
        return Promise.resolve({ ok: true as const });
      }
      return this.decide(holder.name, gapGiB, open, true, (free) => {
        this.props.logger.info('resources.admitted', {
          kind: holder.kind,
          name: holder.name,
          GiB: gapGiB,
          freeGiB: free,
        });
        done = holder.carry(needGiB);
      });
    });
    return outcome.ok ? { ok: true, done: present(done, 'the held rung') } : outcome;
  }

  /**
   * A released holder leaves the count, logged, and settles for SETTLE_MS: a decision in that time that the measured
   * figure alone refuses waits for its memory to come back. The sampling loop ends with the last holder.
   */
  drop(holder: Holder): void {
    const at = this.holders.indexOf(holder);
    if (at === -1) return;
    this.holders.splice(at, 1);
    const now = this.now();
    this.settling = [
      ...this.settling.filter((s) => s.until > now),
      {
        name: holder.name,
        GiB: holder.countedGiB,
        until: now + SETTLE_MS,
        base: this.last === null ? undefined : availableGiB(this.last),
        high: undefined,
        highAt: now,
      },
    ];
    this.props.logger.info('resources.released', { kind: holder.kind, name: holder.name, GiB: holder.countedGiB });
    if (this.holders.length === 0) void this.stop();
  }

  /**
   * Queues a decision (R6): decided after those ahead of it, one at a time, and answered within 60,000 ms of its
   * arrival, the wait and its own decision included. One still waiting then is refused naming the request being
   * decided; one still being decided is refused alone, and its decision, which runs on to its end so that the next
   * waits for it, grants nothing.
   */
  private enqueue(
    what: string,
    decide: (open: () => boolean) => Promise<{ readonly ok: true } | Refusal>,
  ): Promise<{ readonly ok: true } | Refusal> {
    return new Promise((resolve, reject) => {
      const settle = (done: () => void): void => {
        if (pending.answered) return;
        pending.answered = true;
        clearTimeout(pending.timer);
        done();
      };
      const pending: Pending = {
        what,
        decide,
        answer: (outcome) => {
          settle(() => {
            resolve(outcome);
          });
        },
        fail: (error) => {
          settle(() => {
            reject(error);
          });
        },
        answered: false,
        timer: undefined,
      };
      pending.timer = setTimeout(() => {
        const at = this.queue.indexOf(pending);
        if (at !== -1) this.queue.splice(at, 1);
        const behind = at === -1 ? '' : ` (behind ${present(this.deciding, 'the request being decided').what})`;
        const refused = refusal(`${what} was not decided in 60,000 ms${behind}`);
        this.props.logger.warn('resources.refused', { what, needGiB: null, freeGiB: null, detail: refused.detail });
        pending.answer(refused);
      }, DECISION_WAIT_MS);
      this.queue.push(pending);
      this.next();
    });
  }

  /** Decides the request at the head of the queue, when none is being decided. */
  private next(): void {
    if (this.deciding !== undefined) return;
    const pending = this.queue.shift();
    if (pending === undefined) return;
    this.deciding = pending;
    pending
      .decide(() => !pending.answered)
      .then(pending.answer, (error: unknown) => {
        pending.fail(error as Error);
      })
      .finally(() => {
        this.deciding = undefined;
        this.next();
      });
  }

  /**
   * One decision (R7, R8): a reading; if `needGiB` fits, `grant`; else the idle holders whose stop makes it fit are
   * stopped together and a second reading decides once. None stopped when no set of them would do, nor ever when
   * `evict` is false (R40 of the web plan cloud-connect-inference): that request is refused as one no set would do.
   */
  private async decide(
    what: string,
    needGiB: number,
    open: () => boolean,
    evict: boolean,
    grant: (freeGiB: number) => void,
  ): Promise<{ readonly ok: true } | Refusal> {
    const first = await this.settled(what, needGiB);
    if (!first.ok) return this.refused(what, needGiB, null, first);
    if (needGiB <= first.free.freeGiB) {
      if (open()) grant(first.free.freeGiB);
      return { ok: true };
    }
    if (!evict) return this.refused(what, needGiB, first.free, this.detail(what, needGiB, first.free));
    const idle = this.holders
      .filter((h) => h.kind !== 'job' && h.state === 'idle')
      .sort((a, b) => a.lastUsed - b.lastUsed)
      .map((h) => ({ holder: h, GiB: h.countedGiB }));
    const chosen = chooseEvictions(idle, first.free.freeGiB, needGiB);
    if (chosen.length === 0) return this.refused(what, needGiB, first.free, this.detail(what, needGiB, first.free));
    await Promise.all(chosen.map(({ holder }) => this.evict(holder, what)));
    const second = await this.settled(what, needGiB);
    if (!second.ok) return this.refused(what, needGiB, null, second);
    if (needGiB <= second.free.freeGiB) {
      if (open()) grant(second.free.freeGiB);
      return { ok: true };
    }
    return this.refused(what, needGiB, second.free, this.detail(what, needGiB, second.free));
  }

  /**
   * Each settling holder against a reading (the settle after a stop): its base set if it had none, its high mark
   * raised; it has settled, and goes, once its SETTLE_MS have passed, once the memory measured available has risen by
   * all it was counted at, or once that memory has risen and then held for SETTLE_FLAT_MS.
   */
  private observeSettling(free: FreeMemory): void {
    if (this.settling.length === 0) return;
    const now = this.now();
    const available = availableGiB(free);
    this.settling = this.settling.filter((s) => {
      if (s.until <= now) return false;
      s.base ??= available;
      if (available > (s.high ?? s.base) + SETTLE_RISE_GIB) {
        s.high = available;
        s.highAt = now;
      }
      if (stillReturningGiB(s, available) === 0) return false;
      return s.high === undefined || now - s.highAt < SETTLE_FLAT_MS;
    });
  }

  /**
   * A reading for a decision, waiting out the settle after a stop: while `needGiB` does not fit, fits by accounting,
   * and would fit as measured with what the settling holders have not yet given back, it reads again every
   * SETTLE_POLL_MS until it fits or they have settled, logged `resources.settling` at the start and `resources.settled`
   * with its figures at the end. A wait ended by a holder's SETTLE_MS, with the request still short, is logged
   * `resources.settle_timeout` at error instead. Either way a request still short is returned for the caller to
   * refuse: nothing is granted that a reading does not show.
   */
  private async settled(what: string, needGiB: number): Promise<Measured> {
    let measured = await this.measure();
    let wait: { readonly since: number; readonly returning: readonly Settling[] } | undefined;
    while (measured.ok && needGiB > measured.free.freeGiB) {
      const now = this.now();
      const available = availableGiB(measured.free);
      const returningGiB = this.settling.reduce((n, s) => n + stillReturningGiB(s, available), 0);
      const { accountingGiB, measuredGiB } = measured.free;
      if (returningGiB === 0 || needGiB > accountingGiB || needGiB > measuredGiB + returningGiB) {
        if (wait !== undefined) this.waited(what, needGiB, measured.free, wait);
        return measured;
      }
      if (wait === undefined) {
        wait = { since: now, returning: [...this.settling] };
        this.props.logger.info('resources.settling', {
          what,
          needGiB,
          measuredGiB,
          returning: this.settling.map((s) => ({ name: s.name, GiB: floorTenth(stillReturningGiB(s, available)) })),
          deadlineMs: Math.max(...this.settling.map((s) => s.until)) - now,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, SETTLE_POLL_MS));
      measured = await this.measure();
    }
    // A reading that failed mid-wait is logged where it failed; the caller refuses it.
    if (wait !== undefined && measured.ok) this.waited(what, needGiB, measured.free, wait);
    return measured;
  }

  /**
   * The end of a settle: `resources.settled` with the figures it ended on; `resources.settle_timeout` at error when
   * the request is still short and a holder it waited for reached its SETTLE_MS without its memory coming back.
   */
  private waited(
    what: string,
    needGiB: number,
    free: FreeMemory,
    wait: { readonly since: number; readonly returning: readonly Settling[] },
  ): void {
    const now = this.now();
    const waitedMs = now - wait.since;
    const figures = { what, needGiB, freeGiB: free.freeGiB, measuredGiB: free.measuredGiB, waitedMs };
    if (needGiB <= free.freeGiB || !wait.returning.some((s) => s.until <= now)) {
      this.props.logger.info('resources.settled', figures);
      return;
    }
    this.props.logger.error('resources.settle_timeout', {
      ...figures,
      accountingGiB: free.accountingGiB,
      returning: wait.returning.map((s) => ({ name: s.name, GiB: s.GiB })),
      error: new Error(
        `${what}: ${gib(free.measuredGiB)} GiB measured available after ${waitedMs.toLocaleString('en-US')} ms, ${String(needGiB)} GiB needed; the memory released holders held did not come back`,
      ),
    });
  }

  /** Stops one idle holder through its server (R8): released when its exit was seen, `stopping` when not (R37). */
  private async evict(holder: Holder, forWhat: string): Promise<void> {
    const kind = holder.kind === 'job' ? undefined : holder.kind;
    const evictor = this.props.evictors[present(kind, 'an evictable holder')];
    const idleMs = this.now() - holder.lastUsed;
    let stopped: boolean;
    let failure: unknown = new Error(`its exit was not seen`);
    try {
      stopped = await evictor.evict(holder.name);
    } catch (error) {
      stopped = false;
      failure = error;
    }
    if (stopped) {
      this.props.logger.info('resources.evicted', {
        holder: holder.name,
        GiB: holder.countedGiB,
        idleMs,
        for: forWhat,
      });
      holder.release();
      return;
    }
    holder.stopping();
    this.props.logger.error('resources.evict_failed', {
      holder: holder.name,
      GiB: holder.countedGiB,
      pid: holder.pid ?? null,
      error: failure,
    });
  }

  /** A refusal, logged at warn (R7). */
  private refused(what: string, needGiB: number, free: FreeMemory | null, refused: Refusal): Refusal {
    this.props.logger.warn('resources.refused', {
      what,
      needGiB,
      freeGiB: free?.freeGiB ?? null,
      detail: refused.detail,
    });
    return refused;
  }

  /** R7's detail. */
  private detail(what: string, needGiB: number, free: FreeMemory): Refusal {
    const { terms } = free;
    const parts = [
      `${String(terms.machineGiB)} GiB less the system's ${String(terms.systemGiB)}`,
      `colima's ${String(terms.colimaGiB)}`,
      ...(terms.otherVmsGiB > 0 ? [`other colima VMs ${String(terms.otherVmsGiB)} GiB`] : []),
      ...terms.holders.map((h) => `${h.name} ${gib(h.GiB)} GiB`),
      ...terms.foreign.map((f) => `${f.name} ${gib(f.GiB)} GiB`),
    ];
    return refusal(
      `${what} needs ${String(needGiB)} GiB and ${gib(free.freeGiB)} GiB is free (${parts.join(', ')}; ${gib(free.measuredGiB)} GiB measured available)`,
    );
  }

  async freeBeside(): Promise<BesideFree | Refusal> {
    const parts = await this.read();
    if (!parts.ok) return parts;
    const { reading, allocations, foreign } = parts;
    this.last = this.figures(reading, allocations, foreign);
    this.observeSettling(this.last);
    const now = this.holders.reduce((n, h) => n + h.rssNowGiB, 0);
    const claimed = foreign.reduce((n, f) => n + f.GiB, 0);
    const accounting =
      reading.totalGiB - SYSTEM_MEMORY_GIB - allocations.allocatedGiB - allocations.otherVmsGiB - now - claimed;
    const measured = measuredFreeGiB(reading);
    return {
      ok: true,
      freeGiB: floorTenth(Math.min(accounting, measured)),
      accountingGiB: floorTenth(accounting),
      measuredGiB: floorTenth(measured),
      foreign,
    };
  }

  /** A reading and R2's figure from it; or why not. */
  private async measure(): Promise<Measured> {
    const parts = await this.read();
    if (!parts.ok) return parts;
    const free = this.figures(parts.reading, parts.allocations, parts.foreign);
    this.last = free;
    this.observeSettling(free);
    return { ok: true, free };
  }

  /**
   * One `ps` reading classified (fleet-readings R19, R21, R22): the model holders' processes, asha's own VM's, the
   * daemon's other descendants and, only when `wanted.programs` is true, every other process with its name. A managed-only
   * reading (`programs: false`) uses the name-free probe and constructs no external program rows. It admits nothing and
   * holds no queue place. A failed reading is logged where it failed (the reader, the VM finder); `ps` failing leaves
   * every part absent, the VM finder failing leaves `vm`, `server` and `others` absent, since a descendant or an external
   * process cannot then be told from a VM's.
   */
  async memoryParts(wanted: MemoryPartsWanted = { programs: true }): Promise<MemoryParts> {
    let reading: ManagedMemoryReading;
    let full: MemoryReading | undefined;
    try {
      if (wanted.programs) {
        full = await this.props.reader.read();
        reading = full;
      } else {
        reading = await this.props.reader.readManaged();
      }
    } catch (error) {
      if (error instanceof ReadFailed) return {};
      throw error;
    }
    const byKey = new Map(reading.processes.map((p) => [processKey(p), p]));
    const models = this.holders.flatMap((h) => {
      if (h.kind !== 'model' || h.pid === undefined || h.startedAt === undefined) return [];
      const process = byKey.get(processKey({ pid: h.pid, startedAt: h.startedAt }));
      return process === undefined ? [] : [use(process)];
    });
    let own: ReadonlySet<number> | undefined;
    try {
      own = await this.props.vmProcesses.ownPids(reading);
    } catch (error) {
      if (!(error instanceof ReadFailed)) throw error;
    }
    if (own === undefined) return { models };
    const vm = reading.processes.filter((p) => own.has(p.pid));
    const ours = this.descendants(reading.processes);
    const modelPids = new Set(models.map((m) => m.pid));
    const managed: MemoryParts = {
      models,
      vm: vm.map(use),
      server: reading.processes.filter((p) => ours.has(p.pid) && !own.has(p.pid) && !modelPids.has(p.pid)).map(use),
    };
    if (full === undefined) return managed;
    return {
      ...managed,
      others: full.processes
        .filter((p) => !ours.has(p.pid) && !own.has(p.pid) && !modelPids.has(p.pid))
        .map((p) => ({ name: p.ucomm, bytes: bytesOf(p) })),
    };
  }

  /** A reading, the tenants, the VMs' allocations and processes, the holders observed in it; or why not. */
  private async read(): Promise<({ readonly ok: true } & ReadParts) | Refusal> {
    let reading: MemoryReading;
    let vmPids: ReadonlySet<number>;
    let allocations: { readonly allocatedGiB: number; readonly otherVmsGiB: number };
    try {
      reading = await this.props.reader.read();
      try {
        allocations = await this.props.vmAllocations();
      } catch (error) {
        // The reader and the VM finder log their own failures (R1); this one is read from colima's listing here.
        this.props.logger.error('resources.read_failed', { command: COLIMA_LIST, error });
        throw error;
      }
      vmPids = await this.props.vmProcesses.pids(reading);
    } catch (error) {
      return refusal(`the machine's memory could not be read (${(error as Error).message})`);
    }
    let tenants: readonly Tenant[];
    try {
      tenants = await this.props.tenants();
    } catch (error) {
      const file = error instanceof TenantsUnreadable ? error.file : null;
      this.props.logger.error('resources.tenants_unreadable', { file, error });
      return refusal(`the tenants file could not be read (${(error as Error).message})`);
    }
    let foreign: { readonly name: string; readonly GiB: number }[];
    try {
      foreign = await this.foreign(reading, vmPids, tenants);
    } catch (error) {
      return refusal(`the machine's memory could not be read (${(error as Error).message})`);
    }
    this.observeHolders(reading);
    return { ok: true, reading, allocations, foreign };
  }

  /** Each holder's process in this reading: its RSS now and at most; a `stopping` holder whose process is gone, dropped (R37). */
  private observeHolders(reading: MemoryReading): void {
    const byKey = new Map(reading.processes.map((p) => [processKey(p), p]));
    for (const holder of [...this.holders]) {
      if (holder.pid === undefined || holder.startedAt === undefined) continue;
      const process = byKey.get(processKey({ pid: holder.pid, startedAt: holder.startedAt }));
      if (process === undefined) {
        holder.rssNowGiB = 0;
        if (holder.isStopping) holder.release();
        continue;
      }
      holder.rssNowGiB = process.rssGiB;
      holder.peakRssGiB = Math.max(holder.peakRssGiB, process.rssGiB);
    }
  }

  /**
   * The foreign claims of a reading (R3, R4): every process that is not the daemon, not its descendant and not a VM's;
   * a declared tenant's at the larger of its claim and the most it has held, any other's at the most it has held when
   * that is 1 GiB or more. Claims are kept by pid and start time and dropped when the pair is gone.
   */
  private async foreign(
    reading: MemoryReading,
    vmPids: ReadonlySet<number>,
    tenants: readonly Tenant[],
  ): Promise<{ readonly name: string; readonly GiB: number }[]> {
    const ours = this.descendants(reading.processes);
    const foreign = reading.processes.filter((p) => !ours.has(p.pid) && !vmPids.has(p.pid));
    const live = new Set(foreign.map(processKey));
    for (const key of [...this.foreignPeaks.keys()]) if (!live.has(key)) this.foreignPeaks.delete(key);
    this.props.tenantMatcher.forget(live);
    const claims: { name: string; GiB: number }[] = [];
    for (const process of foreign) {
      const key = processKey(process);
      const peak = Math.max(this.foreignPeaks.get(key) ?? 0, process.rssGiB);
      this.foreignPeaks.set(key, peak);
      const tenant = await this.props.tenantMatcher.tenantOf(process, tenants);
      if (tenant !== undefined) claims.push({ name: tenant.name, GiB: Math.max(tenant.claimGiB, peak) });
      else if (peak >= FOREIGN_CLAIM_FROM_GIB) claims.push({ name: process.ucomm, GiB: peak });
    }
    return claims.sort((a, b) => b.GiB - a.GiB);
  }

  /** The daemon's pid and every process descended from it by parent pid. */
  private descendants(processes: readonly ManagedProcessSample[]): ReadonlySet<number> {
    const ours = new Set([this.props.daemonPid]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const p of processes) {
        if (!ours.has(p.pid) && ours.has(p.ppid)) {
          ours.add(p.pid);
          grew = true;
        }
      }
    }
    return ours;
  }

  /** R2: (a) the accounting figure and (b) the measured one, and their terms. */
  private figures(
    reading: MemoryReading,
    allocations: { readonly allocatedGiB: number; readonly otherVmsGiB: number },
    foreign: readonly { readonly name: string; readonly GiB: number }[],
  ): FreeMemory {
    const held = this.holders.reduce((n, h) => n + h.countedGiB, 0);
    const claimed = foreign.reduce((n, f) => n + f.GiB, 0);
    const accounting =
      reading.totalGiB - SYSTEM_MEMORY_GIB - allocations.allocatedGiB - allocations.otherVmsGiB - held - claimed;
    const unfilled = this.holders.reduce((n, h) => n + Math.max(0, h.promiseGiB - h.rssNowGiB), 0);
    const measured = measuredFreeGiB(reading) - unfilled;
    return {
      freeGiB: floorTenth(Math.min(accounting, measured)),
      accountingGiB: floorTenth(accounting),
      measuredGiB: floorTenth(measured),
      terms: {
        machineGiB: reading.totalGiB,
        systemGiB: SYSTEM_MEMORY_GIB,
        colimaGiB: allocations.allocatedGiB,
        otherVmsGiB: allocations.otherVmsGiB,
        holders: this.holders.map((h) => ({ kind: h.kind, name: h.name, GiB: h.countedGiB, state: h.state })),
        foreign,
        wiredGiB: reading.wiredGiB,
        anonymousGiB: reading.anonymousGiB,
        compressorGiB: reading.compressorGiB,
      },
    };
  }

  /** R3: a reading every 5,000 ms while anything is held; a tick whose reading is still out is skipped. */
  private startSampling(): void {
    if (this.sampler !== undefined) return;
    this.sampler = setInterval(() => {
      if (this.sampling) return;
      this.sampling = true;
      // A failed reading is logged where it failed (the reader, the VMs' listing and finder, the tenants' read, the
      // tenant's lsof); the next tick tries again.
      void this.measure().finally(() => {
        this.sampling = false;
      });
    }, SAMPLE_INTERVAL_MS);
  }
}

/** The view's jobs (R33): each job not discarded, its id, channel, command, state, attempt and progress, in order. */
export function viewJobs(records: readonly JobRecord[]): ResourcesView['jobs'] {
  return records
    .filter((r) => !r.discarded)
    .map((r) => ({
      id: r.id,
      channel: r.channel,
      command: r.command,
      state: r.state,
      attempt: r.attempt,
      progress: r.progress === null ? null : { step: r.progress.step, of: r.progress.of },
    }));
}

/** The view R33 prints: `asha --resources`' text, every GiB rounded down to one decimal. */
export function formatResources(view: ResourcesView): string {
  const lines: string[] = [];
  const free = view.free;
  if (free === null) lines.push('free: no reading yet');
  else {
    const { terms } = free;
    lines.push(
      `free ${gib(free.freeGiB)} GiB (accounting ${gib(free.accountingGiB)}, measured ${gib(free.measuredGiB)})`,
      `  machine ${String(terms.machineGiB)} GiB, the system's ${String(terms.systemGiB)}, colima ${String(terms.colimaGiB)}, other colima VMs ${String(terms.otherVmsGiB)}`,
      '  holders',
      ...listed(terms.holders.map((h) => `    ${holderLabel(h)} ${gib(h.GiB)} GiB ${h.state}`)),
      '  foreign',
      ...listed(terms.foreign.map((f) => `    ${f.name} ${gib(f.GiB)} GiB`)),
      `  measured: wired ${gib(terms.wiredGiB)}, anonymous ${gib(terms.anonymousGiB)}, compressor ${gib(terms.compressorGiB)}`,
    );
  }
  lines.push(view.gpu === null ? 'gpu free' : `gpu job ${view.gpu.job} (${view.gpu.pack}/${view.gpu.command})`);
  lines.push('jobs');
  lines.push(
    ...listed(
      view.jobs.map((j) => {
        const step = j.progress === null ? '' : ` step ${String(j.progress.step)} of ${String(j.progress.of)}`;
        return `  ${j.id} ${j.channel} ${j.command} ${j.state} attempt ${String(j.attempt)}${step}`;
      }),
      '  ',
    ),
  );
  return `${lines.join('\n')}\n`;
}

/** A holder as the view names it: a job by its name, "job <id>"; any other by its kind and name. */
function holderLabel(holder: { readonly kind: HolderKind; readonly name: string }): string {
  return holder.kind === 'job' ? holder.name : [holder.kind, holder.name].join(' ');
}

/** A list's lines, or its one `none` line. */
function listed(lines: readonly string[], indent = '    '): readonly string[] {
  return lines.length === 0 ? [`${indent}none`] : lines;
}

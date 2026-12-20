// A persisted agent and a persisted channel, as the supervisor runs them (docs/plans/archive/agent-persistence.md R4, R6,
// R9–R14). A persisted agent's journal records every delivery the channel accepts for it before it is made
// (pending.json), its checkpoint follows every ack — /memory and /workspace copied out of the container through the
// tar reader into a new generation, promoted atomically — and clears the journal through the delivery it follows.
// A failed save is a declared degraded mode: logged at error, a notice on the channel the first time, the agent
// running on; its record then fills, and a full record's refusal names the failure's start and the commands that
// clear it. A persisted channel's board and files are checkpointed after every ack on the channel, coalesced, a
// failed save of either logged and noticed the same way.

import { present } from '../../shared/assert-present.js';
import {
  CHANNEL_ASSETS,
  STATE_SAVE_COALESCE_MS,
  STATE_STOP_CHECKPOINT_MS,
  STATE_BOUNDED_ACK_MS,
  STATE_FULL_ACK_MS,
  STATE_FULL_GRACE_MS,
  AGENT_STOP_GRACE_MS,
  userIdProblem,
  type AgentAsset,
  type ConversationMessage,
  type Delivery,
} from '../../shared/protocol.js';
import type { Blackboard, BoardSnapshot } from '../blackboard/index.js';
import type { Channel, MemberJournal, Resend } from '../channel/index.js';
import type { ContainerRuntime } from '../container-runtime/index.js';
import type { FileSpaces, PrivateSpaceSpec, SnapshotPlan, SpaceFill } from '../files/index.js';
import type { Logger } from '../log.js';
import { incrementalFill, reindexed, saveIncrement } from './increments.js';
import {
  ASSET_BOUNDS,
  FILES_BOUNDS,
  PENDING_MAX_BYTES,
  PENDING_MAX_ENTRIES,
  TAR_BLOCK,
  filesDeletedHeld,
  readStoredEntries,
  tarDirectory,
  tarFile,
  type AgentIdentity,
  type AgentPointer,
  type ChannelPointer,
  type FilesDeletedEntry,
  type GenerationWriter,
  type PendingEntry,
  type PendingKind,
  type PendingRecord,
  type PendingWrite,
  type SavedFilesIndex,
  type SavedIndexEntry,
  type SavedReturnedFile,
  StateStoreCorrupt,
  type StateStore,
  type TarEntry,
} from '../state/index.js';
import type { ChannelAsset } from '../../shared/protocol.js';

/** Why a checkpoint failed (R6); `journal_failed` is a failed write of the record of unsaved deliveries (R9 (a)). */
export type SaveFailure =
  'over_bound' | 'invalid_entry' | 'copy_failed' | 'write_failed' | 'timeout' | 'journal_failed';

/**
 * The deadlines a persisted stop runs to (R10), in ms since the epoch: the end of the ack wait, the latest a
 * checkpoint may end (a checkpoint's own bound is STATE_STOP_CHECKPOINT_MS from its start), the container deadline
 * the drain's grace is counted to, the latest the channel's final checkpoint may start, and the latest it may end.
 */
export interface StopDeadlines {
  readonly ackBy: number;
  readonly checkpointBy: number;
  readonly containerBy: number;
  readonly channelStartBy: number;
  readonly channelBy: number;
}

/**
 * The full stop's (R10): acks until S+65 s, a persisted container's deadline S+70 s, and the channel's checkpoint
 * starting once its agents are checkpointed or gone, by S+2,230 s at the latest — the grace of an agent that persists
 * nothing, so what such a member finishes while it drains is in the channel's files (S+70 s until film-crew decision 86
 * raised that grace; its short review, R1-DESIGN-001).
 */
export function fullStopDeadlines(s: number): StopDeadlines {
  return {
    ackBy: s + STATE_FULL_ACK_MS,
    checkpointBy: Number.POSITIVE_INFINITY,
    containerBy: s + STATE_FULL_GRACE_MS,
    channelStartBy: s + AGENT_STOP_GRACE_MS,
    channelBy: Number.POSITIVE_INFINITY,
  };
}

/** The bounded stop's (R10; persistent-macos R20 item 2): acks by T+30 s, checkpoints by T+35 s, containers and the channel's checkpoint by T+40 s. */
export function boundedStopDeadlines(t: number): StopDeadlines {
  return {
    ackBy: t + STATE_BOUNDED_ACK_MS,
    checkpointBy: t + STATE_BOUNDED_ACK_MS + STATE_STOP_CHECKPOINT_MS,
    containerBy: t + STATE_BOUNDED_ACK_MS + 2 * STATE_STOP_CHECKPOINT_MS,
    channelStartBy: t + STATE_BOUNDED_ACK_MS + STATE_STOP_CHECKPOINT_MS,
    channelBy: t + STATE_BOUNDED_ACK_MS + 2 * STATE_STOP_CHECKPOINT_MS,
  };
}

/**
 * The bound of a checkpoint taken outside a stop, from the start of its writing: its copies, writes, fsyncs and
 * promotion are local and took at most 220 ms at p95 for the largest asset (the plan's E2d), so a minute is far past
 * anything legitimate — a checkpoint still going then is hung, and its member's next delivery waits on it (R10).
 */
export const STATE_CHECKPOINT_MS = 60_000;

/**
 * What a checkpoint of files saved in increments keeps of its bound for its promotion (docs/plans/archive/film-crew.md R34
 * item 2): outside a stop its copies stop at STATE_CHECKPOINT_MS and it is abandoned STATE_STOP_CHECKPOINT_MS later;
 * inside a stop's bound, its copies stop this long before the bound.
 */
const PROMOTE_RESERVE_MS = 1_000;

/** What a channel's checkpoint is for: the usual one, a stop's final one, or the re-index that follows a restore (R34). */
type CheckpointMode = 'checkpoint' | 'final' | 'reindex';

/** Why the checkpoint was abandoned: its bound passed (R10). */
class CheckpointTimedOut extends Error {
  constructor() {
    super('the checkpoint did not finish within its bound');
    this.name = 'CheckpointTimedOut';
  }
}

/** A failure caught while writing an agent's assets: the bound that was hit (its own, or the abort it threw from), or a plain write failure. */
function failureReason(error: unknown, aborted: boolean): SaveFailure {
  if (error instanceof CheckpointTimedOut) return 'timeout';
  return aborted ? 'timeout' : 'write_failed';
}

/** Resolves after `ms` (at once for 0 or less); cancelled with the returned function. */
function sleep(ms: number): { readonly done: Promise<void>; readonly cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const done = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, ms));
  });
  return {
    done,
    cancel: () => {
      clearTimeout(timer);
    },
  };
}

/**
 * Resolves once `signal` aborts (at once if it has); `cancel` drops its listener. A bounded checkpoint races its work
 * against this, so its bound holds whatever the work is waiting on — a copy, a write or an fsync that never returns.
 */
function whenAborted(signal: AbortSignal): { readonly done: Promise<void>; readonly cancel: () => void } {
  let listener: (() => void) | undefined;
  const done = new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    listener = () => {
      resolve();
    };
    signal.addEventListener('abort', listener, { once: true });
  });
  return {
    done,
    cancel: () => {
      if (listener !== undefined) signal.removeEventListener('abort', listener);
    },
  };
}

/** What a checkpoint's writing came to: promoted, or the failure to log. */
type Written =
  | { readonly ok: true }
  | { readonly ok: false; readonly asset: AgentAsset; readonly reason: SaveFailure; readonly error: unknown };

/**
 * The asset one checkpoint is writing, for its failure's `asset` (the unit-test review's R2-SEM-122; debt D77's
 * R1-DESIGN-042), as the channel's `writing` is (the s1 review's R1-DESIGN-019). One per checkpoint, never on the
 * instance: an abandoned checkpoint's writing goes on in the background beside the next one's, and must not move the
 * asset the next one's failure names.
 */
interface InProgress {
  asset: AgentAsset;
}

/** The command that removes an agent's saved state (R5). */
export function resetCommand(id: AgentIdentity): string {
  const team = id.team === null ? '' : ` team=${id.team}`;
  return `asha --reset-state channel=${id.channel} name=${id.name}${team}`;
}

/** The kind of a delivery, as the record names it (R9 (a)). */
function pendingKind(message: ConversationMessage): PendingKind {
  if (message.call?.role === 'question') return 'call_question';
  if (message.call?.role === 'gather') return 'call_gather';
  return message.kind === 'input' ? 'input' : 'internal';
}

/**
 * A `saveState` whose checkpoint did not promote (docs/plans/chat.md, step 11; R51): `reason` is the failure's word (R6)
 * and nothing else, so the message names no path, user or text. The agent's persisted folders are as the last promoted
 * checkpoint left them; trying again is allowed, so `retryable` is true.
 */
export class StateSaveFailed extends Error {
  readonly retryable = true;
  constructor(readonly reason: SaveFailure) {
    super(`the save failed (${reason}); the agent's persisted folders are as the last promoted checkpoint left them`);
    this.name = 'StateSaveFailed';
  }
}

/** Why no checkpoint will answer a `saveState`: the agent is being stopped, or it has left the channel. */
type StateSaveEnd = 'stopping' | 'left';

/** A `saveState` that no checkpoint of the agent's will answer, because the agent is stopping or has left (R51): not retryable. */
export class StateSaveEnded extends Error {
  readonly retryable = false;
  constructor(readonly reason: StateSaveEnd) {
    super(
      reason === 'stopping'
        ? 'the agent is being stopped, so no further save is taken'
        : 'the agent has left the channel, so no further save is taken',
    );
    this.name = 'StateSaveEnded';
  }
}

/**
 * An erase of a thread (chat step 11, R61) removed a user's entries from a record of unsaved deliveries and the record
 * could not be written: the file still holds them. The message names the agent and nothing of what was erased; the erase
 * is told, and repeating it writes the record.
 */
class PendingEraseFailed extends Error {
  constructor(
    readonly identity: string,
    cause: unknown,
  ) {
    super(`the record of unsaved deliveries of ${identity} could not be written`, { cause });
    this.name = 'PendingEraseFailed';
  }
}

/** Whether an entry is an input of `user` in `thread`: what an erase of that thread removes (R61). */
const inputOf =
  (user: string, thread: string) =>
  (entry: PendingEntry): boolean =>
    entry.kind === 'input' && entry.user === user && entry.thread === thread;

/**
 * What an erase of `user`'s `thread` removes from a record (R61): the user's inputs of that thread, and the entries of the
 * other kinds — a call's question, a gather; they hold no text — of the conversations of those inputs and of `begun`, the
 * conversations of the thread the channel holds, since without their input they are skipped at the next launch with a
 * notice, for a conversation that no longer exists.
 */
function erasable(
  entries: readonly PendingEntry[],
  user: string,
  thread: string,
  begun: readonly string[],
): (entry: PendingEntry) => boolean {
  const isInput = inputOf(user, thread);
  const conversations = new Set([...begun, ...entries.filter(isInput).map((e) => e.conversation)]);
  return (entry) => isInput(entry) || (entry.kind !== 'input' && conversations.has(entry.conversation));
}

/** Waits for a record's write; `PendingEraseFailed` when it did not reach the disk. */
async function writtenOrFailed(identity: string, written: Promise<PendingWrite>): Promise<void> {
  const w = await written;
  if (!w.ok) throw new PendingEraseFailed(identity, w.error);
}

/**
 * What of `user`'s `thread` leaves a record nothing else is writing, the removal on disk before this resolves with how
 * many entries went (R61; `erasable` says which). A record that is not written fails with `PendingEraseFailed`; its repeat
 * loads the file again and writes it.
 */
export async function erasePendingThread(
  identity: string,
  pending: PendingRecord,
  user: string,
  thread: string,
  begun: readonly string[],
): Promise<number> {
  const { removed, written } = pending.remove(erasable(pending.entries, user, thread, begun));
  await writtenOrFailed(identity, written);
  return removed.length;
}

/** A `saveState` waiting for the checkpoint that answers it. */
interface SaveWaiter {
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

/** One persisted agent's own state and the collaborators its checkpoint, restore and stop need. */
export interface PersistedAgentProps {
  readonly identity: AgentIdentity;
  readonly key: string;
  readonly assets: readonly AgentAsset[];
  readonly state: StateStore;
  readonly runtime: ContainerRuntime;
  readonly logger: Logger;
  readonly clock: () => Date;
  /** This daemon run's start: an entry of this run is never re-sent (R9 (c)). */
  readonly daemonStartedAt: string;
  readonly pending: PendingRecord;
  /** The promoted generation's pointer at launch, if any. */
  readonly pointer: AgentPointer | undefined;
  readonly recipe: string;
  /** The ladder its recipe named and its launch's rung, written at every checkpoint (model-ladder R8); null for a model. */
  readonly ladder: { readonly id: string; readonly model: string } | null;
  readonly image: { readonly name: string; readonly source: string; readonly schema: string };
  readonly container: string;
  readonly channel: Channel;
  /** Its handle, once it has joined. */
  readonly handle: () => string | undefined;
  /** The daemon is stopping: a delivery that ends without an ack then keeps its entry for the next run (R9 (c)). */
  readonly closing: () => boolean;
  /** The stop's deadlines, once a stop has begun: every checkpoint from then on is bounded by them (R10). */
  readonly stopDeadlines: () => StopDeadlines | undefined;
}

/** A persisted agent's record, checkpoints and stop (R9, R10). One per running persisted agent. */
export class PersistedAgent {
  private generation: number;
  /**
   * The delivery made to the agent and not yet acknowledged. `acked` settles once its fate is known: true at its ack,
   * false when it ended without one (the agent exited), so a stop's ack wait ends then rather than at its deadline (R234).
   */
  private hand:
    | { readonly delivery: Delivery; readonly acked: Promise<boolean>; readonly resolve: (acked: boolean) => void }
    | undefined;
  /**
   * The checkpoints chained, running or queued, oldest first, each with its controller; `own` for one begun for a
   * `saveState` request rather than for a delivery's ack or a stop (R62). A stop bounds every one (`bound`).
   */
  private readonly chained: {
    readonly done: Promise<'promoted' | 'failed'>;
    readonly controller: AbortController;
    readonly own: boolean;
  }[] = [];
  /** A save has failed in this run: its notice was posted (R6: once per identity per run). */
  private noticed = false;
  /**
   * The failing run (R6, R9 (a); the owner's answer to persisted-pending-over-bound, 2026-10-23): when the first
   * checkpoint since the last promoted one failed — while they fail, none clears the record (R9 (b)) — and whether a
   * full record's notice was posted in it. A promoted checkpoint ends it.
   */
  private failing: { readonly since: string; noticed: boolean } | undefined;
  /** Deliveries made without an entry: gathers to a full record (R9 (a)). */
  private readonly unrecorded = new Set<string>();
  /**
   * Deliveries acknowledged whose entries may still be in the record: a checkpoint after an ack that failed keeps
   * them (R9 (b)), and the next promoted checkpoint — an ack's, or a stop's with nothing in hand — follows them.
   */
  private readonly acked = new Set<string>();
  /** Each delivery made to it in this run, by id: the conversation it was made in (patterns-phase-5 R1). */
  private readonly conversationOf = new Map<string, string>();
  /**
   * The messages whose entries an erase of their thread removed while a re-send of them could still arrive (chat step 11,
   * R61): an earlier run's entries, which the launch planned to re-send. A re-send the channel had already queued is still
   * delivered and writes no entry, as the one it would replace is gone, and its message leaves here as it arrives. One
   * the launch's plan dropped is not kept, as nothing will arrive for it. So there are never more than the record held at
   * the launch.
   */
  private readonly erased = new Set<string>();
  /**
   * The `saveState` requests not yet answered (chat step 11, R51). A checkpoint that begins takes every one waiting and
   * answers them with its outcome, so a checkpoint is never the answer to a request made after it began.
   */
  private readonly waiting: SaveWaiter[] = [];
  /** When the last checkpoint of its own (one begun for a request) began; undefined before the first. */
  private ownBegan: number | undefined;
  /** A checkpoint of its own is chained behind the running one and has not begun. */
  private ownQueued = false;
  /** The timer that begins the next one of its own when the 2,000 ms after the last has passed. */
  private ownTimer: { readonly cancel: () => void } | undefined;
  /** Set once a stop has begun or the agent has left: what a request is told, and why none begins after. */
  private ending: StateSaveEnded | undefined;
  /**
   * The delivery the newest promoted generation's pointer names: a checkpoint that follows none (a save made outside a
   * delivery) names it again, so a generation never loses what the last one named.
   */
  private namedLast: string | null;

  constructor(private readonly props: PersistedAgentProps) {
    this.generation = props.pointer?.generation ?? 0;
    this.namedLast = props.pointer?.lastDelivery ?? null;
  }

  get assets(): readonly AgentAsset[] {
    return this.props.assets;
  }

  /** The delivery the agent holds and has not acknowledged, if any. */
  get inHand(): Delivery | undefined {
    return this.hand?.delivery;
  }

  /**
   * The checkpoint step of a stop (R10, R62): the one a delivery's ack began, which the stop waits for, bounded by its
   * deadlines — or, when none is running, one at once. A checkpoint of `saveState` running or queued is not that: it
   * began before the stop, or runs nothing once the stop has begun, so the stop waits for it and then takes its own, which
   * answers the requests that waited. Resolves when the last of them has ended.
   */
  async stopCheckpoint(deadlines: StopDeadlines): Promise<void> {
    const newest = this.chained.at(-1);
    if (newest === undefined) {
      await this.checkpoint(null);
      return;
    }
    for (const run of this.chained) this.bound(run, deadlines);
    await newest.done;
    if (newest.own) await this.checkpoint(null);
  }

  /**
   * The agent asks for a save outside a message (chat step 11, R51). It is answered once a checkpoint that began after
   * the request is promoted, and told `StateSaveFailed` when that checkpoint failed. With none of its own begun in the
   * last STATE_SAVE_COALESCE_MS one begins at once; every request that comes while one of its own runs, or within that
   * long of its beginning, shares the next, which begins that long after the last — so a burst makes two checkpoints.
   * A checkpoint a delivery's ack begins after the request answers it too. A request after a stop began or the agent
   * left is refused, and one waiting then is told so (`beginStop`, `endSaves`): none stays unsettled, no timer is left.
   */
  saveState(): Promise<void> {
    if (this.ending !== undefined) return Promise.reject(this.ending);
    const answered = new Promise<void>((resolve, reject) => {
      this.waiting.push({ resolve, reject });
    });
    this.scheduleOwn();
    return answered;
  }

  /** Begins the checkpoint of its own the waiting requests need: now, or when the window after the last one's beginning is over. */
  private scheduleOwn(): void {
    if (this.ownQueued || this.ownTimer !== undefined) return;
    const since = this.ownBegan === undefined ? STATE_SAVE_COALESCE_MS : Date.now() - this.ownBegan;
    if (since >= STATE_SAVE_COALESCE_MS) {
      this.ownQueued = true;
      void this.enqueue(null, undefined, true);
      return;
    }
    const timer = sleep(STATE_SAVE_COALESCE_MS - since);
    this.ownTimer = timer;
    void timer.done.then(() => {
      if (this.ownTimer !== timer) return;
      this.ownTimer = undefined;
      if (this.waiting.length > 0) this.scheduleOwn();
    });
  }

  /** The requests a checkpoint that is beginning now answers; the window's timer, with nobody left to wait, is cancelled. */
  private takeWaiting(): SaveWaiter[] {
    const answering = this.waiting.splice(0);
    if (answering.length > 0) {
      this.ownTimer?.cancel();
      this.ownTimer = undefined;
    }
    return answering;
  }

  /**
   * A stop has begun (chat step 11, R51): no request is taken from here on, the window's timer is gone, and the requests
   * waiting are refused `stopping` at once (R240). Kept for the stop's own checkpoint, a request made inside a delivery —
   * a reply's save before its post — would wait for a checkpoint that comes only after the ack the stop waits for, and the
   * ack only after the post: the stop would wait out its ack deadline and lose the reply. Refused, the agent goes on, and
   * the checkpoint its ack begins keeps what it finished. A request a checkpoint already took is answered by that one.
   */
  beginStop(): void {
    this.endSaves('stopping');
  }

  /**
   * No checkpoint will answer a request waiting from here on (R51): the stop's checkpoint step has ended, the container
   * has exited, or the agent left. Each is told why, once; the first reason stands. Safe to call again.
   */
  endSaves(reason: StateSaveEnd): void {
    this.ending ??= new StateSaveEnded(reason);
    this.ownTimer?.cancel();
    this.ownTimer = undefined;
    for (const waiter of this.waiting.splice(0)) waiter.reject(this.ending);
  }

  /**
   * An erase of `user`'s `thread` (chat step 11, R61; `erasable` says what goes): leaves this agent's record of unsaved
   * deliveries — in memory at once, in the turn it is asked, so no checkpoint writes it back and no delivery recorded
   * after it is touched (R63), and on disk before this resolves with how many entries went. An acknowledgement that comes
   * later for an entry so removed is accepted and follows what the newest acknowledged entry in the record would (R64).
   * `PendingEraseFailed` when the record could not be written; repeating it writes it. `notResent` are the messages the
   * launch's plan no longer holds, whose re-send will never come: no id of them is kept.
   */
  async eraseThread(
    user: string,
    thread: string,
    begun: readonly string[],
    notResent: ReadonlySet<string>,
  ): Promise<number> {
    const { pending, key, daemonStartedAt } = this.props;
    const { removed, written } = pending.remove(erasable(pending.entries, user, thread, begun));
    for (const entry of removed)
      if (
        entry.kind === 'input' &&
        entry.attempts === 0 &&
        entry.daemonStartedAt !== daemonStartedAt &&
        !notResent.has(entry.messageId)
      )
        this.erased.add(entry.messageId);
    this.prune();
    await writtenOrFailed(key, removed.length > 0 ? written : pending.flush());
    return removed.length;
  }

  /** The channel's view of it. */
  journal(): MemberJournal {
    return {
      fits: (message, deliveryId) => this.fits(message, deliveryId),
      record: (delivery) => this.record(delivery),
      resending: (delivery) => this.resending(delivery),
      acknowledged: (delivery) => this.acknowledged(delivery),
      unacknowledged: (delivery, reason) => {
        this.unacknowledged(delivery, reason);
      },
      left: () => {
        this.left();
      },
    };
  }

  /** The supervisor made a delivery to the agent: it holds it until its ack. */
  delivered(delivery: Delivery): void {
    let resolve!: (acked: boolean) => void;
    const acked = new Promise<boolean>((r) => (resolve = r));
    this.hand = { delivery, acked, resolve };
  }

  /**
   * Waits for the ack of the delivery in hand until `deadline` (ms since the epoch): true when it came; false at the
   * deadline, or as soon as the delivery ended without one (R234).
   */
  async ackBy(deadline: number): Promise<boolean> {
    const hand = this.hand;
    if (hand === undefined) return true;
    const wait = sleep(deadline - Date.now());
    try {
      return await Promise.race([hand.acked, wait.done.then(() => false)]);
    } finally {
      wait.cancel();
    }
  }

  private entryOf(delivery: Delivery): PendingEntry {
    const m = delivery.message;
    const kind = pendingKind(m);
    return {
      messageId: m.id,
      conversation: m.conversation,
      deliveryId: delivery.deliveryId,
      daemonStartedAt: this.props.daemonStartedAt,
      afterGeneration: this.generation,
      attempts: 0,
      // For a user's input, the time the user sent it: the resuming launch prints it (R9 (h)).
      savedAt: kind === 'input' ? m.at : this.props.clock().toISOString(),
      kind,
      ...(kind === 'input'
        ? {
            user: m.user,
            text: m.text,
            to: m.to,
            // The label of its conversation and the key it was sent with (chat step 9, R17): the re-send gives them again.
            ...(m.thread === undefined ? {} : { thread: m.thread }),
            ...(m.key === undefined ? {} : { key: m.key }),
          }
        : {}),
    };
  }

  /**
   * Undefined when one more delivery of `message` fits the record; else the refusal's detail (R9 (a)): what the record
   * holds and its bound, and why it is full — its checkpoints failing since a time, so they clear none of it, with the
   * commands that clear it, or not failing, so it clears as the agent works — and, the first time in a failing run, the
   * always-shown notice on the channel (the owner's answer to persisted-pending-over-bound). Counts, a time, the
   * identity and the commands only: never an entry's text or a user (R9 (h)).
   */
  private fits(message: ConversationMessage, deliveryId: string): string | undefined {
    const { pending, key, identity } = this.props;
    const over = pending.wouldOverflow(this.entryOf({ deliveryId, message, traceparent: '' }));
    if (over === undefined) return undefined;
    this.props.logger.warn('state.pending_full', {
      identity: key,
      entries: over.entries,
      bytes: over.bytes,
      kind: pendingKind(message),
    });
    const holds = `${String(pending.entries.length)} entries and ${String(pending.bytes)} bytes`;
    const bound = `${String(PENDING_MAX_ENTRIES)} entries and ${String(PENDING_MAX_BYTES)} bytes`;
    const full = `agent ${key}'s record of unsaved deliveries is full: it holds ${holds}, and this delivery would take it past its bound of ${bound}`;
    const failing = this.failing;
    if (failing === undefined)
      return `${full}; its checkpoints are not failing, so its entries leave as it acknowledges their deliveries and their conversations finish`;
    const clear = `to clear it: asha --stop channel=${identity.channel}, then ${resetCommand(identity)}`;
    if (!failing.noticed) {
      failing.noticed = true;
      const handle = present(this.props.handle(), "a persisted member's handle");
      this.props.channel.notice(
        `⚠ ${handle}'s record of unsaved deliveries is full (${holds}; its bound is ${bound}) and its checkpoints have failed since ${failing.since}, so messages to it are refused; ${clear}`,
      );
    }
    return `${full}; its checkpoints have failed since ${failing.since}, so they clear none of its entries; ${clear}`;
  }

  private async record(delivery: Delivery): Promise<void> {
    this.conversationOf.set(delivery.deliveryId, delivery.message.conversation);
    const entry = this.entryOf(delivery);
    if (entry.kind === 'call_gather') {
      const over = this.props.pending.wouldOverflow(entry);
      if (over !== undefined) {
        // A gather has no sender to refuse: it is made without an entry (R9 (a)); all a crash then loses is (d)'s notice.
        this.props.logger.warn('state.pending_full', {
          identity: this.props.key,
          entries: over.entries,
          bytes: over.bytes,
          kind: 'call_gather',
        });
        this.unrecorded.add(delivery.deliveryId);
        return;
      }
    }
    const written = await this.props.pending.add(entry);
    if (!written.ok) this.saveFailed('pending', 'journal_failed', written.error, delivery.message.conversation);
  }

  private async resending(delivery: Delivery): Promise<void> {
    const original = delivery.message.redelivered?.originalMessage;
    const entry = this.props.pending.entries.find((e) => e.messageId === original);
    if (entry === undefined) {
      // Its entry was erased with its thread while the re-send waited in the channel's queue (R61): delivered, with none.
      if (original !== undefined && this.erased.delete(original)) {
        this.props.logger.info('state.redelivery_erased', { identity: this.props.key, originalMessage: original });
        return;
      }
      throw new Error(`resending: ${this.props.key} holds no entry for message ${String(original)}`);
    }
    this.conversationOf.set(delivery.deliveryId, delivery.message.conversation);
    // Once, and counted before it goes (R9 (e)): a message that crashes the agent is not re-sent again. Its kept mark
    // is dropped: the promotion after the re-sent turn decides again, on the re-sent conversation (patterns-phase-5 R1).
    const unkept: PendingEntry = { ...entry };
    delete (unkept as { kept?: true }).kept;
    const written = await this.props.pending.replace(entry.deliveryId, {
      ...unkept,
      attempts: entry.attempts + 1,
      deliveryId: delivery.deliveryId,
    });
    if (!written.ok) this.saveFailed('pending', 'journal_failed', written.error, delivery.message.conversation);
    this.props.logger.info('state.redelivered', { identity: this.props.key, originalMessage: entry.messageId });
  }

  /** The ack: the checkpoint that follows it, bounded by the stop's deadlines once a stop has begun (R10). */
  private async acknowledged(delivery: Delivery): Promise<void> {
    this.acked.add(delivery.deliveryId);
    this.unrecorded.delete(delivery.deliveryId);
    const hand = this.hand;
    if (hand?.delivery.deliveryId === delivery.deliveryId) {
      this.hand = undefined;
      hand.resolve(true);
    }
    await this.checkpoint(delivery.deliveryId, delivery.message.conversation);
  }

  private unacknowledged(delivery: Delivery, reason: 'agent_exited' | 'expired'): void {
    // No ack can come now: a stop waiting for one is told at once, not at its deadline (R234).
    const hand = this.hand;
    if (hand?.delivery.deliveryId === delivery.deliveryId) {
      this.hand = undefined;
      hand.resolve(false);
    }
    // A stop of the daemon leaves every entry for the next run's re-send (R9 (c)); the stop has removed a re-send's.
    if (this.props.closing()) return;
    if (this.unrecorded.delete(delivery.deliveryId)) return;
    const { removed, written } = this.props.pending.remove((e) => e.deliveryId === delivery.deliveryId);
    removed.forEach(() => {
      this.props.logger.error('state.redelivery_failed', {
        identity: this.props.key,
        reason,
        error: new Error(`an unsaved delivery ended without an ack: ${reason}`),
      });
    });
    void written.then((w) => {
      if (!w.ok) this.saveFailed('pending', 'journal_failed', w.error);
    });
  }

  /**
   * The agent left the channel (patterns-phase-5 R3): outside a stop, its kept inputs are removed — their conversations
   * end with the harness's reply — each logged `state.redelivery_failed` `agent_exited`; a settle that follows finds
   * none left and writes nothing — a removal writes only what it removes, though the last write failed (`PendingRecord`)
   * — so nothing of this run writes the record a relaunch or an erase loads next. A stop leaves them for the next run
   * (R9 (c)).
   */
  private left(): void {
    this.endSaves('left');
    this.erased.clear();
    if (this.props.closing()) return;
    const { removed, written } = this.props.pending.remove((e) => e.kept === true);
    removed.forEach(() => {
      this.props.logger.error('state.redelivery_failed', {
        identity: this.props.key,
        reason: 'agent_exited',
        error: new Error('a kept input whose agent left the channel before its conversation was finished'),
      });
    });
    void written.then((w) => {
      if (!w.ok) this.saveFailed('pending', 'journal_failed', w.error);
    });
  }

  /**
   * A kept input's conversation settled (patterns-phase-5 R3): its kept entries are removed and
   * `state.pending_settled` logged — unless the daemon is stopping and no agent replied, when they are left for the
   * next run.
   */
  private settled(conversation: string): void {
    if (this.props.closing() && !this.props.channel.agentReplied(conversation)) return;
    const { removed, written } = this.props.pending.remove(
      (e) => e.kept === true && this.conversationOfEntry(e) === conversation,
    );
    if (removed.length > 0)
      this.props.logger.info('state.pending_settled', { identity: this.props.key, entries: removed.length });
    this.prune();
    void written.then((w) => {
      if (!w.ok) this.saveFailed('pending', 'journal_failed', w.error);
    });
  }

  /** Forgets the conversation of every delivery the record no longer holds, and its acknowledgement: both stay as small as the record. */
  private prune(): void {
    const held = new Set(this.props.pending.entries.map((e) => e.deliveryId));
    for (const id of this.conversationOf.keys()) if (!held.has(id)) this.conversationOf.delete(id);
    for (const id of this.acked) if (!held.has(id)) this.acked.delete(id);
  }

  /** The conversation an entry's delivery was made in during this run; else the one the record names. */
  private conversationOfEntry(entry: PendingEntry): string {
    return this.conversationOf.get(entry.deliveryId) ?? entry.conversation;
  }

  /**
   * A stop that got no ack (R10, R9 (f)): the previous checkpoint kept, `state.stop_unsaved` logged, and every
   * re-sent entry not acknowledged removed as `stop_unsaved` — a message is never re-sent twice; the rest stay for
   * the next run.
   */
  async stopUnsaved(): Promise<void> {
    this.props.logger.warn('state.stop_unsaved', { identity: this.props.key });
    const { removed, written } = this.props.pending.remove((e) => e.attempts > 0);
    removed.forEach(() => {
      this.props.logger.error('state.redelivery_failed', {
        identity: this.props.key,
        reason: 'stop_unsaved',
        error: new Error('a re-sent delivery got no ack before its stop'),
      });
    });
    const w = await written;
    if (!w.ok) this.saveFailed('pending', 'journal_failed', w.error);
  }

  /**
   * One checkpoint (R4, R6, R10, R11): every persisted asset copied out of the container through the tar reader into a
   * new generation, bounded, then promoted, and the journal cleared through `lastDelivery`. Runs one at a time; one
   * begun during a stop, or running when a stop begins, is bounded by STATE_STOP_CHECKPOINT_MS from its start and by
   * the stop's checkpoint deadline, and abandoned past it as a failed save with reason `timeout`, the previous
   * generation kept. A failure is R6's degraded mode and never throws.
   */
  checkpoint(lastDelivery: string | null, conversation?: string): Promise<'promoted' | 'failed'> {
    return this.enqueue(lastDelivery, conversation, false);
  }

  /**
   * `checkpoint`'s body: chained behind the running one. At its beginning the checkpoint takes the `saveState` requests
   * waiting and answers them with its outcome. One `own` — begun for a request — that finds none waiting (a delivery's
   * checkpoint answered them first), or a stop begun, runs nothing.
   */
  private enqueue(
    lastDelivery: string | null,
    conversation: string | undefined,
    own: boolean,
  ): Promise<'promoted' | 'failed'> {
    const previous = this.chained.at(-1)?.done ?? Promise.resolve('promoted' as const);
    const controller = new AbortController();
    const done = previous.then(async (): Promise<'promoted' | 'failed'> => {
      if (own) {
        this.ownQueued = false;
        if (this.waiting.length === 0 || this.ending !== undefined) return 'promoted';
        this.ownBegan = Date.now();
      }
      const answering = this.takeWaiting();
      try {
        return await this.save(lastDelivery, controller, conversation, answering);
      } finally {
        // Whatever the save did, every request it took is answered: an unexpected throw fails them, never leaves them.
        for (const waiter of answering.splice(0)) waiter.reject(new StateSaveFailed('write_failed'));
      }
    });
    const run = { done, controller, own };
    this.chained.push(run);
    void done.then(() => {
      this.chained.splice(this.chained.indexOf(run), 1);
    });
    const deadlines = this.props.stopDeadlines();
    if (deadlines !== undefined) this.bound(run, deadlines);
    return done;
  }

  /** Bounds a chained checkpoint by a stop's deadlines (R10): 5 s from now, and the stop's checkpoint deadline. */
  private bound(
    run: { readonly done: Promise<unknown>; readonly controller: AbortController },
    deadlines: StopDeadlines,
  ): void {
    const until = Math.min(Date.now() + STATE_STOP_CHECKPOINT_MS, deadlines.checkpointBy);
    const timer = sleep(until - Date.now());
    void timer.done.then(() => {
      run.controller.abort(new CheckpointTimedOut());
    });
    void run.done.then(timer.cancel, timer.cancel);
  }

  /**
   * The checkpoint: its writing raced against its bound. Abandoned, it is a failed save with reason `timeout` at once;
   * the writing goes on in the background, discards its generation when it sees the abort, and logs nothing more —
   * unless its promotion was already under way, in which case the complete generation it promotes is logged as such.
   */
  private async save(
    delivery: string | null,
    controller: AbortController,
    conversation: string | undefined,
    answering: SaveWaiter[],
  ): Promise<'promoted' | 'failed'> {
    const { state, key } = this.props;
    // What this checkpoint follows (R9 (b)): the ack's delivery, or — a stop's checkpoint, or a save made outside a
    // delivery, with nothing in hand — the newest acknowledged delivery a failed checkpoint left in the record; its
    // promotion clears through it (the lead's decision of 2026-09-29 made that path reachable; found by the bounded
    // review of 8c8af95). With none, the generation names again what the last one named (chat step 11, R51), so a save
    // beside a delivery in hand never un-names a delivery already saved, which a restart would then re-send.
    // What was acknowledged when it began, and no more (R65): an entry acknowledged during the copy is not in what it copies.
    const acknowledged = new Set(this.acked);
    const followed = delivery ?? this.newestAcknowledged(acknowledged);
    const lastDelivery = followed ?? this.namedLast;
    const dir = state.agentDir(this.props.identity);
    const signal = controller.signal;
    // Outside a stop, the checkpoint's own bound; a stop adds its tighter one (bound).
    const own = sleep(STATE_CHECKPOINT_MS);
    void own.done.then(() => {
      controller.abort(new CheckpointTimedOut());
    });
    const abandoned = whenAborted(signal);
    // Until its first copy begins no asset is being written: a begin() that fails or hangs names the first, the one the
    // generation begins with, as the channel's checkpoint does — `asset` is never absent from the record. From then on
    // it is the asset being copied, and through the promotion the last one written.
    const writing: InProgress = { asset: present(this.props.assets[0], "the persisted agent's first asset") };
    const outcome: Written = await Promise.race([
      this.write(signal, lastDelivery, writing),
      abandoned.done.then((): Written => ({
        ok: false,
        asset: writing.asset,
        reason: 'timeout',
        error: signal.reason,
      })),
    ]);
    abandoned.cancel();
    own.cancel();
    if (!outcome.ok) {
      // The failing run begins with its first failure; a full record's refusal names it (persisted-pending-over-bound).
      this.failing ??= { since: this.props.clock().toISOString(), noticed: false };
      this.saveFailed(outcome.asset, outcome.reason, outcome.error, conversation);
      if (outcome.reason === 'over_bound')
        await state.setFull(dir, outcome.asset, true).catch((error: unknown) => {
          this.props.logger.error('state.cleanup_failed', { identity: key, error });
        });
      // R9 (b): an entry leaves the record only when a checkpoint that follows it is promoted. A failed one keeps the
      // acknowledged message, re-sent at the next run with the retry line (the owner's answer to resume-duplicate-actions,
      // "allow repeats, and tell the agent it is a retry"); the failure itself is state.save_failed above, at error.
      for (const waiter of answering.splice(0)) waiter.reject(new StateSaveFailed(outcome.reason));
      return 'failed';
    }
    this.namedLast = lastDelivery;
    // Promoted: the failing run, if any, is over; the next failure begins another, with its own notice.
    this.failing = undefined;
    for (const asset of this.props.assets)
      await state.setFull(dir, asset, false).catch((error: unknown) => {
        this.props.logger.error('state.cleanup_failed', { identity: key, error });
      });
    if (followed !== null) await this.clearThrough(followed, acknowledged);
    for (const waiter of answering.splice(0)) waiter.resolve();
    return 'promoted';
  }

  /**
   * Copies every asset into a new generation and promotes it; never rejects. A failed generation is discarded. Each
   * failure names `writing.asset`, the asset being written when it failed (save() says which that is at each step).
   */
  private async write(signal: AbortSignal, lastDelivery: string | null, writing: InProgress): Promise<Written> {
    const { state, key } = this.props;
    const dir = state.agentDir(this.props.identity);
    let gen;
    try {
      gen = await state.begin(dir);
    } catch (error) {
      return { ok: false, asset: writing.asset, reason: 'write_failed', error };
    }
    const discard = (g: typeof gen) =>
      g.discard().catch((error: unknown) => {
        this.props.logger.error('state.cleanup_failed', { identity: key, generation: g.generation, error });
      });
    let failure: { readonly asset: AgentAsset; readonly reason: SaveFailure; readonly error: unknown } | undefined;
    try {
      failure = await this.copyAssets(gen, signal, writing);
      if (failure === undefined && signal.aborted) throw signal.reason;
    } catch (error) {
      failure = { asset: writing.asset, reason: failureReason(error, signal.aborted), error };
    }
    if (failure !== undefined) {
      await discard(gen);
      return { ok: false, ...failure };
    }
    try {
      const pointer = await gen.promote<AgentPointer>(
        {
          kind: 'agent',
          recipe: this.props.recipe,
          image: this.props.image.name,
          source: this.props.image.source,
          schema: this.props.image.schema,
          lastDelivery,
          handle: present(this.props.handle(), "a checkpointed agent's handle"),
          ...(this.props.ladder === null ? {} : { ladder: this.props.ladder }),
        },
        key,
      );
      this.generation = pointer.generation;
      return { ok: true };
    } catch (error) {
      // A failure before the pointer's rename leaves the previous pointer, and discard removes the new generation; one
      // after it (PromotionUnsynced) leaves the new pointer, and discard removes nothing. Either is said (R4, R6).
      await discard(gen);
      return { ok: false, asset: writing.asset, reason: 'write_failed', error };
    }
  }

  /**
   * Copies every configured asset out of the container into `gen`, each named in `writing` as its copy begins; the
   * first failure, or undefined once all are copied.
   */
  private async copyAssets(
    gen: GenerationWriter,
    signal: AbortSignal,
    writing: InProgress,
  ): Promise<{ readonly asset: AgentAsset; readonly reason: SaveFailure; readonly error: unknown } | undefined> {
    const { runtime } = this.props;
    for (const asset of this.props.assets) {
      writing.asset = asset;
      let copied: { ok: true } | { ok: false; detail: string } = { ok: true };
      const result = await gen.writeTar(asset, ASSET_BOUNDS[asset], async (push) => {
        copied = await runtime.copyOut(
          this.props.container,
          `/${asset}`,
          async (chunk) => ((await push(chunk)) === undefined ? 'more' : 'stop'),
          signal,
        );
      });
      // The copy's outcome first (the s1 review's R1-DESIGN-004): a dead container's empty stdout fails the
      // normaliser as invalid_entry, which would name the packer and lose docker cp's exit and stderr (§11) — those
      // are the cause, said in copy_failed. The normaliser's own failure counts only when the copy gave it a stream.
      const c = copied as { ok: true } | { ok: false; detail: string };
      if (!c.ok) return { asset, reason: 'copy_failed', error: new Error(c.detail) };
      if (!result.ok) return { asset, reason: result.reason, error: new Error(`${result.entry}: ${result.detail}`) };
    }
    return undefined;
  }

  /** The newest delivery in the record among `acknowledged`, if any. */
  private newestAcknowledged(acknowledged: ReadonlySet<string>): string | null {
    const entries = this.props.pending.entries;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const id = present(entries[i], 'a pending entry at a valid index').deliveryId;
      if (acknowledged.has(id)) return id;
    }
    return null;
  }

  /**
   * Removes the entry of `deliveryId` and every entry before it (R9 (b)) but the kept ones; a user's input among them
   * whose conversation is unfinished but for this delivery is kept instead, `state.pending_kept`, and its conversation's
   * settle watched (patterns-phase-5 R1–R3).
   */
  private async clearThrough(followed: string, acknowledged: ReadonlySet<string>): Promise<void> {
    const entries = this.props.pending.entries;
    // An entry erased with its thread, before the ack or since the checkpoint began, clears what the newest entry still in
    // the record among those acknowledged when the checkpoint began would, so none of another person's is sent twice
    // (R64) and none acknowledged during the copy, whose work it does not hold, is dropped (R65).
    const deliveryId = entries.some((e) => e.deliveryId === followed)
      ? followed
      : (this.newestAcknowledged(acknowledged) ?? followed);
    const at = entries.findIndex((e) => e.deliveryId === deliveryId);
    const keep = new Set(
      entries
        .slice(0, at + 1)
        .filter(
          (e) =>
            e.kind === 'input' &&
            e.kept !== true &&
            this.props.channel.unfinishedWithout(this.conversationOfEntry(e), deliveryId),
        )
        .map((e) => e.deliveryId),
    );
    const { removed, marked, written } = this.props.pending.clearThrough(deliveryId, keep);
    if (marked.length > 0) {
      this.props.logger.info('state.pending_kept', { identity: this.props.key, entries: marked.length });
      for (const conversation of new Set(marked.map((e) => this.conversationOfEntry(e))))
        this.props.channel.whenSettled(conversation, () => {
          this.settled(conversation);
        });
    }
    for (const e of removed) this.acked.delete(e.deliveryId);
    this.acked.delete(deliveryId);
    this.prune();
    const w = await written;
    if (!w.ok) this.saveFailed('pending', 'journal_failed', w.error);
  }

  /**
   * R6's degraded mode: `state.save_failed` at error, and — the first time per identity per daemon run — the
   * always-shown notice on the channel, in the conversation whose delivery the save followed when there is one.
   */
  private saveFailed(asset: AgentAsset | 'pending', reason: SaveFailure, error: unknown, conversation?: string): void {
    this.props.logger.error('state.save_failed', { identity: this.props.key, asset, reason, error });
    if (this.noticed) return;
    this.noticed = true;
    const handle = present(this.props.handle(), "a checkpointed agent's handle");
    this.props.channel.notice(
      `⚠ ${handle}'s state is not being saved (${reason}); what it does from now on is lost when it stops`,
      conversation,
    );
  }
}

/** What a launch does with the record's entries (R9 (b)–(e)): the re-sends, and whether any was skipped (for the notice). */
export interface ResendPlan {
  readonly resends: readonly (Resend & { readonly entry: PendingEntry })[];
  readonly skipped: number;
}

/**
 * At a launch, before anything is re-sent (R9 (b)–(e)): the entries up to the pointer's lastDelivery removed
 * (`state.pending_cleared`); `state.pending_found` for what remains; then each entry removed and logged when it
 * must not be re-sent — this run's (`same_run`), one re-sent before (`daemon_lost`), an agent's message or a call's
 * in a conversation whose input is re-sent (`state.redelivery_superseded`, patterns-phase-5 R4) or in another
 * (`state.redelivery_skipped`), a user the rule refuses (`user_invalid`) — and the rest returned, in order.
 */
export async function planResends(props: {
  readonly key: string;
  readonly pending: PendingRecord;
  readonly lastDelivery: string | null;
  readonly daemonStartedAt: string;
  readonly logger: Logger;
}): Promise<ResendPlan> {
  const { key, pending, logger } = props;
  if (props.lastDelivery !== null && pending.entries.some((e) => e.deliveryId === props.lastDelivery)) {
    const { removed, written } = pending.clearThrough(props.lastDelivery);
    await requireWritten(written);
    logger.info('state.pending_cleared', { identity: key, entries: removed.length });
  }
  if (pending.entries.length === 0) return { resends: [], skipped: 0 };
  logger.warn('state.pending_found', {
    identity: key,
    entries: pending.entries.length,
    savedAt: present(pending.entries[0], 'the first pending entry').savedAt,
  });
  const failed = (reason: string) => {
    logger.error('state.redelivery_failed', {
      identity: key,
      reason,
      error: new Error(`an unsaved delivery cannot be re-sent: ${reason}`),
    });
  };
  let skipped = 0;
  // The conversations whose user input this launch re-sends: an agent's message or a call's in one of them is
  // superseded — the re-sent input replays the conversation — and goes with no notice (patterns-phase-5 R4).
  const replayed = new Set(
    pending.entries
      .filter(
        (e) =>
          e.kind === 'input' &&
          e.attempts === 0 &&
          e.daemonStartedAt !== props.daemonStartedAt &&
          userIdProblem(present(e.user, "an input entry's user"), { isDefault: false }) === undefined,
      )
      .map((e) => e.conversation),
  );
  const { written } = pending.remove((e) => {
    if (e.attempts === 0 && e.daemonStartedAt === props.daemonStartedAt) {
      failed('same_run');
      return true;
    }
    if (e.kind !== 'input' && replayed.has(e.conversation)) {
      logger.info('state.redelivery_superseded', { identity: key, kind: e.kind });
      return true;
    }
    if (e.kind !== 'input') {
      skipped += 1;
      logger.warn('state.redelivery_skipped', { identity: key, kind: e.kind });
      return true;
    }
    if (e.attempts > 0) {
      failed('daemon_lost');
      return true;
    }
    if (userIdProblem(present(e.user, "an input entry's user"), { isDefault: false }) !== undefined) {
      failed('user_invalid');
      return true;
    }
    return false;
  });
  await requireWritten(written);
  return {
    resends: pending.entries.map((entry) => ({
      entry,
      originalMessage: entry.messageId,
      originalConversation: entry.conversation,
      user: present(entry.user, "an input entry's user"),
      text: present(entry.text, "an input entry's text"),
      savedAt: entry.savedAt,
      addressed: entry.to !== null && entry.to !== undefined,
      ...(entry.thread === undefined ? {} : { thread: entry.thread }),
      ...(entry.key === undefined ? {} : { key: entry.key }),
    })),
    skipped,
  };
}

/** A launch cannot go on with a record it could not write: that would re-send what it just decided not to. */
async function requireWritten(written: Promise<{ ok: true } | { ok: false; error: unknown }>): Promise<void> {
  const w = await written;
  if (!w.ok) throw new Error('the record of unsaved deliveries could not be written', { cause: w.error });
}

/**
 * The restore archive (R11, R13): the stored generation's tars, each without its end marker, then the recipe's
 * documents the restored /workspace lacks — within R6's bound, the first that would pass it and every later one
 * skipped — then the end marker. Streamed from the stored files as it is read. Returns the documents added and
 * skipped, for the caller's log.
 */
export async function restoreArchive(props: {
  readonly state: StateStore;
  readonly dir: string;
  readonly pointer: AgentPointer;
  readonly documents: readonly { readonly path: string; readonly content: Uint8Array }[];
  readonly mtime: number;
}): Promise<{
  readonly archive: () => AsyncIterable<Uint8Array>;
  readonly added: readonly string[];
  readonly skipped: readonly string[];
}> {
  const { state, dir, pointer } = props;
  const stored = (Object.keys(pointer.assets) as AgentAsset[]).map((asset) => state.assetPath(dir, pointer, asset));
  const workspace =
    pointer.assets.workspace === undefined
      ? undefined
      : await readStoredEntries(state.assetPath(dir, pointer, 'workspace'), 'workspace', (file) => state.stream(file));
  const present = new Map((workspace ?? []).map((e): [string, TarEntry] => [e.name, e]));
  let files = (workspace ?? []).filter((e) => e.type === 'file').length;
  let bytes = (workspace ?? []).reduce((n, e) => n + (e.type === 'file' ? e.size : 0), 0);
  const extra: Buffer[] = [];
  const added: string[] = [];
  const skipped: string[] = [];
  // Without a persisted /workspace, the documents still go in: the archive replaces the documents' own copy.
  if (workspace === undefined) extra.push(tarDirectory('workspace', props.mtime));
  for (const doc of props.documents) {
    const name = `workspace/${doc.path}`;
    if (present.has(name)) continue;
    if (
      workspace !== undefined &&
      (files + 1 > ASSET_BOUNDS.workspace.maxFiles || bytes + doc.content.byteLength > ASSET_BOUNDS.workspace.maxBytes)
    ) {
      skipped.push(doc.path);
      continue;
    }
    const parts = name.split('/');
    for (let i = 2; i < parts.length; i += 1) {
      const d = parts.slice(0, i).join('/');
      if (!present.has(d)) {
        extra.push(tarDirectory(d, props.mtime));
        present.set(d, { name: d, type: 'directory' });
      }
    }
    extra.push(tarFile(name, doc.content, props.mtime));
    present.set(name, { name, type: 'file', size: doc.content.byteLength, sha256: '' });
    files += 1;
    bytes += doc.content.byteLength;
    added.push(doc.path);
  }
  const archive = async function* (): AsyncIterable<Uint8Array> {
    for (const file of stored) {
      // Each stored tar ends with two zero blocks: everything before them is its entries.
      const size = await state.fileSize(file);
      yield* state.stream(file, { start: 0, end: size - 2 * TAR_BLOCK - 1 });
    }
    for (const part of extra) yield part;
    yield Buffer.alloc(2 * TAR_BLOCK);
  };
  return { archive, added, skipped };
}

/** Where each channel asset's changes are that a failed save loses, as R6's channel notice names them (R1-SEM-038). */
const CHANGES_LOST: Readonly<Record<ChannelAsset, string>> = { board: 'on its board', files: 'in /channel' };

/** A persisted channel's own state and the collaborators its final checkpoint needs. */
export interface PersistedChannelProps {
  readonly channel: string;
  readonly team: string;
  /** What the team persists (R1): the board, the channel's file space (agent-files R15), or both. */
  readonly assets: readonly ChannelAsset[];
  /** The channel's file space, snapshotted under its lock with every unused upload left out (agent-files R15). */
  readonly files: FileSpaces;
  /**
   * Posts the always-shown notice on the channel (R6): at its first failed checkpoint in the run, whichever asset
   * failed — the stop's final checkpoint included — naming everything the team persists.
   */
  readonly notice: (text: string) => void;
  readonly state: StateStore;
  readonly logger: Logger;
  readonly board: () => Blackboard;
  /** An agent that keeps memory is online on the channel now (R7). */
  readonly keepsMemoryOnline: () => boolean;
  readonly pointer: ChannelPointer | undefined;
  readonly stopDeadlines: () => StopDeadlines | undefined;
  /**
   * Its team declares an allowance (docs/plans/archive/film-crew.md R32, R34): its files are saved in increments — only what
   * changed, copied without the space's lock, promoted in part at the bound — and restored in bounded archives. Absent:
   * the space is saved whole in each generation, as agent-files R15 has it.
   */
  readonly increments?: true;
  /**
   * The team's spaces private to some members (docs/plans/archive/model-training-team.md R29): saved with the files, each beside
   * them in the generation and as they are — whole, or in increments — once its first member has made it in this run;
   * until then its last save is carried into each new generation, so none is dropped. None: the channel's files alone.
   */
  readonly spaces?: readonly PrivateSpaceSpec[];
}

/** What a promoted checkpoint's files leave to compare the next with: the channel's index and each team space's (R29). */
interface Held {
  readonly index?: readonly SavedIndexEntry[];
  readonly spaces: ReadonlyMap<string, SavedFilesIndex>;
}

/** Why a checkpoint's write failed, its asset aside. */
type WriteFailure = {
  readonly reason: 'timeout' | 'write_failed' | 'over_bound' | 'invalid_entry' | 'copy_failed';
  readonly error: unknown;
};

/**
 * A persisted channel's board (R14) and file space (agent-files R15): checkpointed after every ack on the channel, one
 * running and one waiting at most, both in one generation. Under an allowance its files are saved in increments
 * (film-crew R34; increments.ts), and a checkpoint also follows each output with files and each hand-off.
 */
export class PersistedChannel {
  private tainted: boolean;
  private running: Promise<void> | undefined;
  /** The checkpoint in flight's abort, kept on the instance so the stop can end it past its own bound (the s1 review's R1-DESIGN-018). */
  private runningAbort: AbortController | undefined;
  /** The asset a save in flight is writing, for the failure log's `asset` (the s1 review's R1-DESIGN-019). */
  private writing: ChannelAsset | undefined;
  private waiting = false;
  /** Set once the stop's final checkpoint begins: no other checkpoint starts after it (R10). */
  private finalising = false;
  /** Aborted once the stop's final checkpoint is due: a checkpoint's copies in increments end with it (R34). */
  private readonly stopBegan = new AbortController();
  private fullLogged = false;
  /** A checkpoint has failed in this run, whichever asset failed: its notice was posted (R6: once per identity per run). */
  private noticed = false;
  /**
   * The last promoted index of files saved in increments (film-crew R34): what the next listing is compared with.
   * Read from the pointer's generation at first use, then replaced by each promotion.
   */
  private index: readonly SavedIndexEntry[] | undefined;
  /** Each team space's last promoted index in increments (model-training-team R29), as `index` is the channel's. */
  private readonly spaceIndexes = new Map<string, SavedFilesIndex>();
  /** The pointer last promoted, or the one the channel resumed from: what a space not made yet is carried from (R29). */
  private current: ChannelPointer | undefined;

  constructor(private readonly props: PersistedChannelProps) {
    this.tainted = props.pointer?.memoryTainted === true;
    this.current = props.pointer;
  }

  /** What the team persists on this channel (R14's mismatch check compares a joining team's with it). */
  get assets(): readonly ChannelAsset[] {
    return this.props.assets;
  }

  /** Whether its saved state was written while an agent that keeps memory was online (R7). */
  get memoryTainted(): boolean {
    return this.tainted;
  }

  /**
   * A file was returned or a unit handed on (docs/plans/archive/film-crew.md R34 item 2): a channel whose files are saved in
   * increments is checkpointed after each, one at a time, a trigger during a checkpoint folded into the next. Any
   * other channel is checkpointed after its acks alone.
   */
  wrote(): void {
    if (this.props.increments === true) this.request();
  }

  /**
   * After a restore of files saved in increments (R34 item 4): the restored space listed (R32b), each restored file's
   * listed `mtimeMs` recorded in the index, and that index promoted as a generation with no copies — a restore writes
   * every file again, at the archive's whole second, so without it the first checkpoint would copy the whole space.
   * A failure is a failed save, logged and noticed; the files are restored all the same. A space restored from a whole
   * save — its team declared no allowance when it was saved — has no index to re-time, and keeps that save until its
   * first checkpoint in increments has copied every file ({@link writeIncrement}).
   */
  async reindex(): Promise<void> {
    if (this.props.increments !== true || this.stopBegan.signal.aborted) return;
    if (this.index === undefined && this.props.pointer?.filesIncrements === undefined) return;
    // After whatever runs now — looked at again after each wait, since the one that ended may have started the one
    // that waited — and never once the stop's final checkpoint has begun.
    while (this.running !== undefined) await this.running;
    if (this.finalising) return;
    // It runs as a checkpoint does: one asked for meanwhile waits for it, and runs after; a stop can end it.
    const controller = new AbortController();
    this.runningAbort = controller;
    const work = this.runReindex(controller).finally(() => {
      if (this.runningAbort === controller) this.runningAbort = undefined;
      this.running = undefined;
      if (this.waiting && !this.finalising) {
        this.waiting = false;
        this.request();
      }
    });
    this.running = work;
    await work;
  }

  /**
   * After a team space was restored from files saved in increments, as its first member made it (model-training-team
   * R29; film-crew R34 item 4 for the channel's): the restored space listed, and each restored file's listed `mtimeMs`
   * taken into its index — held for the next checkpoint to compare with, not promoted, since its generations are the
   * saved ones the pointer keeps — so the first checkpoint after it copies only what changed. Run in a checkpoint's
   * turn, bounded as one; a listing that fails is logged `state.save_failed` and the index stays as saved, so the next
   * checkpoint copies the space again. A space saved whole has no index to re-time.
   */
  async spaceRestored(name: string): Promise<void> {
    if (this.props.increments !== true || this.stopBegan.signal.aborted) return;
    while (this.running !== undefined) await this.running;
    if (this.finalising) return;
    const controller = new AbortController();
    this.runningAbort = controller;
    const work = this.runSpaceReindex(name, controller).finally(() => {
      if (this.runningAbort === controller) this.runningAbort = undefined;
      this.running = undefined;
      if (this.waiting && !this.finalising) {
        this.waiting = false;
        this.request();
      }
    });
    this.running = work;
    await work;
  }

  private async runSpaceReindex(name: string, controller: AbortController): Promise<void> {
    const { files, channel, logger } = this.props;
    const timer = sleep(STATE_CHECKPOINT_MS);
    void timer.done.then(() => {
      controller.abort(new CheckpointTimedOut());
    });
    try {
      const saved = await this.previousSpaceIndex(name);
      if (saved === undefined) return;
      const listing = await files.saveListing(channel, controller.signal, name);
      if (!listing.ok) {
        logger.error('state.save_failed', {
          identity: channel,
          asset: 'files',
          space: name,
          reason: controller.signal.aborted ? 'timeout' : 'copy_failed',
          error: new Error(listing.detail),
        });
        return;
      }
      this.spaceIndexes.set(name, reindexed(saved, listing.entries));
    } finally {
      timer.cancel();
    }
  }

  private async runReindex(controller: AbortController): Promise<void> {
    const timer = sleep(STATE_CHECKPOINT_MS);
    void timer.done.then(() => {
      controller.abort(new CheckpointTimedOut());
    });
    try {
      await this.save(controller.signal, Number.POSITIVE_INFINITY, 'reindex');
    } finally {
      timer.cancel();
    }
  }

  /** Asks for a checkpoint: runs now, or once the running one ends; never more than one waiting. */
  request(): void {
    if (this.finalising) return;
    if (this.running !== undefined) {
      this.waiting = true;
      return;
    }
    const controller = new AbortController();
    this.runningAbort = controller;
    this.running = this.run(controller).finally(() => {
      if (this.runningAbort === controller) this.runningAbort = undefined;
      this.running = undefined;
      if (this.waiting && !this.finalising) {
        this.waiting = false;
        this.request();
      }
    });
  }

  /**
   * No checkpoint from here on, for a team whose launch failed: resolves once one running has ended, promoting what it has
   * copied. No final one is made: what the channel holds is its saved files and a launch that never was a team's.
   */
  async end(): Promise<void> {
    this.finalising = true;
    this.waiting = false;
    this.stopBegan.abort(new Error("the team's launch failed"));
    await this.running;
  }

  /** The stop's final checkpoint (R10): after the running one, bounded by 5 s and the stop's channel deadline. */
  async final(deadlines: StopDeadlines): Promise<void> {
    // From here no checkpoint starts but this one: a waiting request is folded into it, never run beside it.
    this.finalising = true;
    this.waiting = false;
    // A checkpoint in increments running now ends its copies at once and promotes what it has copied (film-crew R34
    // item 2), so its files are kept and the final checkpoint — the small files, the ledgers — still runs within
    // the bound; without this it would copy on to its own 60 s, be aborted at this bound, and lose both.
    this.stopBegan.abort(new Error('the channel is stopping'));
    const controller = new AbortController();
    const until = Math.min(Date.now() + STATE_STOP_CHECKPOINT_MS, deadlines.channelBy);
    const timer = sleep(until - Date.now());
    void timer.done.then(() => {
      controller.abort(new CheckpointTimedOut());
    });
    try {
      // A checkpoint still running when the final one is due counts against the same bound: past it, this bound
      // aborts the running checkpoint too — its own 60 s one would hold the space's snapshot lock ~55 s past the
      // deadline, and stopChannel's files.remove waits on that lock (the s1 review's R1-DESIGN-018).
      const abandoned = whenAborted(controller.signal);
      await Promise.race([this.running, abandoned.done]);
      abandoned.cancel();
      if (controller.signal.aborted) {
        // The running checkpoint ends with this abort, whatever its own bound says; its own save reports it too.
        this.runningAbort?.abort(controller.signal.reason);
        this.saveFailed(
          this.writing ?? present(this.props.assets[0], "the persisted channel's first asset"),
          'timeout',
          controller.signal.reason,
        );
        return;
      }
      await this.save(controller.signal, until - PROMOTE_RESERVE_MS, 'final');
    } finally {
      timer.cancel();
    }
  }

  /** Logs `state.channel_full` once per channel per run when the board is full (R14). */
  boardFull(): void {
    if (this.fullLogged) return;
    this.fullLogged = true;
    this.props.logger.warn('state.channel_full', {
      channel: this.props.channel,
      asset: 'board',
      reset: `asha --reset-state channel=${this.props.channel}`,
    });
  }

  private async run(requestAbort?: AbortController): Promise<void> {
    const deadlines = this.props.stopDeadlines();
    // The controller this.request() put on the instance (the s1 review's R1-DESIGN-018), so the stop can end this
    // checkpoint past its own bound; a run without one (never in production) aborts only itself.
    const controller = requestAbort ?? new AbortController();
    const { until, copyBy } = this.ends(deadlines);
    const timer = sleep(until - Date.now());
    void timer.done.then(() => {
      controller.abort(new CheckpointTimedOut());
    });
    try {
      await this.save(controller.signal, copyBy, 'checkpoint');
    } finally {
      timer.cancel();
    }
  }

  /**
   * When a checkpoint begun now is abandoned (`until`), and when the copies of one that saves in increments stop so
   * that what they copied is promoted first (`copyBy`; film-crew R34 item 2). Saved whole, outside a stop: abandoned
   * at STATE_CHECKPOINT_MS. In increments, outside a stop: its copies stop at STATE_CHECKPOINT_MS and it has
   * STATE_STOP_CHECKPOINT_MS more to promote. Inside a stop, either way: the stop's bound, the copies stopping
   * PROMOTE_RESERVE_MS before it.
   */
  private ends(deadlines: StopDeadlines | undefined): { readonly until: number; readonly copyBy: number } {
    const now = Date.now();
    if (deadlines !== undefined) {
      const until = Math.min(now + STATE_STOP_CHECKPOINT_MS, deadlines.channelBy);
      return { until, copyBy: until - PROMOTE_RESERVE_MS };
    }
    const copyBy = now + STATE_CHECKPOINT_MS;
    return { until: this.props.increments === true ? copyBy + STATE_STOP_CHECKPOINT_MS : copyBy, copyBy };
  }

  /**
   * The channel's checkpoint, raced against its bound as an agent's is: abandoned, it is a failed save with reason
   * `timeout` at once, and the writing, going on in the background, discards its generation and logs nothing more.
   * A failed save is R6's degraded mode (saveFailed), the previous generation kept.
   */
  private async save(signal: AbortSignal, copyBy: number, mode: CheckpointMode): Promise<void> {
    const abandoned = whenAborted(signal);
    const outcome = await Promise.race([
      this.write(signal, copyBy, mode),
      abandoned.done.then(() => ({
        ok: false as const,
        asset: this.writing,
        reason: 'timeout' as const,
        error: signal.reason as unknown,
      })),
    ]);
    abandoned.cancel();
    if (outcome.ok) return;
    this.saveFailed(outcome.asset, outcome.reason, outcome.error);
  }

  /**
   * R6's degraded mode, for every failed checkpoint of the channel — the stop's final one included: `state.save_failed`
   * at error, and — the first time per daemon run, whichever asset failed — the always-shown notice. One generation
   * holds the board and the files and a failure discards it whole, so the notice names everything the team persists
   * (the unit-test review's R1-SEM-038).
   */
  private saveFailed(asset: ChannelAsset | undefined, reason: SaveFailure, error: unknown): void {
    const { channel, assets } = this.props;
    this.props.logger.error('state.save_failed', { identity: channel, asset, reason, error });
    if (this.noticed) return;
    this.noticed = true;
    const lost = CHANNEL_ASSETS.filter((a) => assets.includes(a))
      .map((a) => CHANGES_LOST[a])
      .join(' and ');
    this.props.notice(
      `⚠ channel ${channel}'s state is not being saved (${reason}); what changes ${lost} from now on is lost when it stops`,
    );
  }

  /** Writes the board and the file space into a new generation and promotes it; never rejects. A failed generation is discarded. */
  private async write(
    signal: AbortSignal,
    copyBy: number,
    mode: CheckpointMode,
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly asset: ChannelAsset;
        readonly reason: 'timeout' | 'write_failed' | 'over_bound' | 'invalid_entry' | 'copy_failed';
        readonly error: unknown;
      }
  > {
    const { state, logger, channel } = this.props;
    const dir = state.channelDir(channel);
    const snapshot: BoardSnapshot | undefined = this.props.assets.includes('board')
      ? this.props.board().snapshot()
      : undefined;
    const tainted = this.tainted || this.props.keepsMemoryOnline();
    let gen: GenerationWriter | undefined;
    // Tracked on the instance as it changes, so an abandoned save's failure log names the asset in flight, not
    // always the first (a hung files snapshot is `files`) — the s1 review's R1-DESIGN-019.
    let asset: ChannelAsset = (this.writing = present(this.props.assets[0], "the persisted channel's first asset"));
    const discard = async (): Promise<void> => {
      if (gen === undefined) return;
      const g = gen;
      await g.discard().catch((cleanup: unknown) => {
        logger.error('state.cleanup_failed', { identity: channel, generation: g.generation, error: cleanup });
      });
    };
    try {
      gen = await state.begin(dir);
      if (snapshot !== undefined) {
        asset = this.writing = 'board';
        await gen.writeJson('board', snapshot, snapshot.entries.length);
      }
      let held: Held = { spaces: new Map() };
      if (this.props.assets.includes('files')) {
        asset = this.writing = 'files';
        const written = await this.writeFiles(gen, signal, copyBy, mode);
        if ('reason' in written) {
          await discard();
          return { ok: false, asset: 'files', ...written };
        }
        held = written;
      }
      if (signal.aborted) throw signal.reason;
      this.current = await gen.promote<ChannelPointer>(
        { kind: 'channel', team: this.props.team, lastDelivery: null, memoryTainted: tainted },
        channel,
      );
      this.tainted = tainted;
      // Promoted: its index is what the next listing is compared with (film-crew R34).
      if (held.index !== undefined) this.index = held.index;
      for (const [name, saved] of held.spaces) this.spaceIndexes.set(name, saved);
      await this.pruneDeleted(this.current);
      return { ok: true };
    } catch (error) {
      await discard();
      return { ok: false, asset, reason: signal.aborted ? 'timeout' : 'write_failed', error };
    }
  }

  /**
   * After a promotion (docs/plans/archive/files-delete-rename.md R17): every deleted returned file's entry none of whose ids the
   * promoted generation's returned files hold is dropped. The checkpoint is promoted either way: a failure is logged
   * `files.deleted_prune_failed`, and the entry is dropped at the next promotion or fill.
   */
  private async pruneDeleted(pointer: ChannelPointer): Promise<void> {
    const { state, logger, channel } = this.props;
    try {
      await state.updateFilesDeleted(channel, async (entries) =>
        entries.length === 0
          ? entries
          : filesDeletedHeld(entries, await state.readFilesReturned(state.channelDir(channel), pointer)),
      );
    } catch (error) {
      logger.error('files.deleted_prune_failed', { channel, error });
    }
  }

  /**
   * The last promoted index's entries (film-crew R34): held from the last promotion, else read from the generation the
   * channel resumed from; none for a channel whose files were never saved in increments.
   */
  private async previousIndex(): Promise<readonly SavedIndexEntry[]> {
    if (this.index !== undefined) return this.index;
    const { state, channel, pointer } = this.props;
    const saved = pointer === undefined ? undefined : await state.readFilesIndex(state.channelDir(channel), pointer);
    return saved?.entries ?? [];
  }

  /**
   * Writes the files of a channel saved in increments into `gen` (film-crew R34; increments.ts): the space listed, its
   * changed files copied without its lock until `copyBy`, and the index, the file table and the returned files beside
   * them — or, after a restore, the index alone with each file's listed `mtimeMs`. The index to hold once promoted, or
   * the failure (without `asset`).
   */
  private async writeIncrement(
    gen: GenerationWriter,
    signal: AbortSignal,
    copyBy: number,
    mode: CheckpointMode,
  ): Promise<
    | { readonly failed: undefined; readonly index: readonly SavedIndexEntry[] }
    | { readonly failed: { readonly reason: 'timeout' | 'copy_failed'; readonly error: unknown } }
  > {
    const { channel, files, logger } = this.props;
    const previous = await this.previousIndex();
    if (mode === 'reindex') {
      const listing = await files.saveListing(channel, signal);
      if (!listing.ok) return { failed: { reason: 'copy_failed', error: new Error(listing.detail) } };
      const index = reindexed({ bounds: listing.bounds, entries: previous }, listing.entries);
      await gen.writeFilesIndex(index);
      await gen.writeFilesTable(listing.table);
      await gen.writeFilesReturned(listing.returned);
      return { failed: undefined, index: index.entries };
    }
    const saved = await saveIncrement({
      channel,
      files,
      logger,
      gen,
      previous,
      signal,
      copyBy,
      final: mode === 'final',
      // The final checkpoint is the stop's own: nothing ends its copies but its bound.
      ...(mode === 'final' ? {} : { endCopies: this.stopBegan.signal }),
    });
    if (!saved.ok) return { failed: { reason: signal.aborted ? 'timeout' : saved.reason, error: saved.error } };
    // The first checkpoint in increments of a space whose last save is whole (its team declared no allowance then):
    // that save holds every file, and an index that names only some would replace it. Kept until one names them all.
    if (saved.left > 0 && this.index === undefined && this.savedWhole())
      return {
        failed: {
          reason: 'copy_failed',
          error: new Error(
            `the first checkpoint in increments left ${String(saved.left)} of the space's files unsaved; its whole save is kept until one copies them all`,
          ),
        },
      };
    return { failed: undefined, index: saved.index.entries };
  }

  /**
   * The files asset into `gen`: the channel's space, whole or in increments, then each team space with it
   * (model-training-team R29), whose failure is the files' as the channel's own is — but for a space cut by the shared
   * end of the copies, which keeps its last save (keepCutSpace). The first failure, or the indexes to hold once promoted.
   */
  private async writeFiles(
    gen: GenerationWriter,
    signal: AbortSignal,
    copyBy: number,
    mode: CheckpointMode,
  ): Promise<WriteFailure | Held> {
    const written =
      this.props.increments === true
        ? await this.writeIncrement(gen, signal, copyBy, mode)
        : { failed: await this.writeFilesAsset(gen, signal) };
    if (written.failed !== undefined) return written.failed;
    const spaces = new Map<string, SavedFilesIndex>();
    for (const space of this.props.spaces ?? []) {
      const one = await this.writeSpace(gen, space, signal, copyBy, mode);
      if ('reason' in one) {
        const kept = await this.keepCutSpace(gen, space.name, one, signal);
        if (kept !== undefined) return kept;
      } else if (one.index !== undefined) spaces.set(space.name, one.index);
    }
    return { ...('index' in written ? { index: written.index } : {}), spaces };
  }

  /**
   * A team space whose copies the checkpoint's shared `copyBy` cut before it had copied one file — the channel's own
   * copies, or an earlier space's, ran to it — is logged `state.space_save_failed` by the space's name and keeps its
   * last good save (model-training-team R29, Answered 43): carried unchanged, or nothing written when it has none, and
   * the channel's files promoted as without the space. A last save that cannot be carried (saved whole, the files now
   * in increments) is returned with the cut as its reason; so is any other failure, a cut by the checkpoint's own bound
   * included, each failing the checkpoint as before.
   */
  private async keepCutSpace(
    gen: GenerationWriter,
    name: string,
    failure: WriteFailure,
    signal: AbortSignal,
  ): Promise<WriteFailure | undefined> {
    if (failure.reason !== 'timeout' || signal.aborted) return failure;
    this.props.logger.error('state.space_save_failed', {
      channel: this.props.channel,
      space: name,
      reason: failure.reason,
      error: failure.error,
    });
    if (this.current?.spaces?.[name] === undefined) return undefined;
    const carried = await this.carrySpace(gen, name);
    return 'reason' in carried ? failure : undefined;
  }

  /**
   * One team space into `gen` (model-training-team R29): made in this run, saved as the channel's files are — in
   * increments, its index to hold once promoted, or whole under its snapshot — and, not made yet, its last save
   * carried. A space neither made nor saved writes nothing. A reindex of the channel's files carries every space's
   * index unchanged. The failure, or what to hold.
   */
  private async writeSpace(
    gen: GenerationWriter,
    space: PrivateSpaceSpec,
    signal: AbortSignal,
    copyBy: number,
    mode: CheckpointMode,
  ): Promise<WriteFailure | { readonly index?: SavedFilesIndex }> {
    const { files, channel, logger } = this.props;
    const { name } = space;
    const saved = this.current?.spaces?.[name];
    const made = files.privateExists(channel, name);
    if (!made || mode === 'reindex') {
      if (saved === undefined) return {};
      return this.carrySpace(gen, name);
    }
    if (this.props.increments !== true) return (await this.writeSpaceWhole(gen, space, signal)) ?? {};
    const previous = await this.previousSpaceIndex(name);
    const result = await saveIncrement({
      channel,
      space: name,
      files,
      logger,
      gen,
      previous: previous?.entries ?? [],
      signal,
      copyBy,
      final: mode === 'final',
      ...(mode === 'final' ? {} : { endCopies: this.stopBegan.signal }),
    });
    if (!result.ok) return { reason: signal.aborted ? 'timeout' : result.reason, error: result.error };
    // Its first save in increments after a whole one keeps the whole one until an index names every file, as the channel's.
    if (result.left > 0 && previous === undefined && saved !== undefined && saved.increments === undefined)
      return {
        reason: 'copy_failed',
        error: new Error(
          `space ${name}'s first checkpoint in increments left ${String(result.left)} of its files unsaved; its whole save is kept until one copies them all`,
        ),
      };
    return { index: result.index };
  }

  /**
   * A team space's last save carried into `gen` unchanged (R29): its index, whose generations the pointer keeps, or
   * its whole tar copied as stored. A save in the other form than the channel's files are now in — the team's
   * allowance changed since — cannot be carried without its space, and fails the checkpoint until its member makes it.
   */
  private async carrySpace(gen: GenerationWriter, name: string): Promise<WriteFailure | Record<string, never>> {
    const { state, channel } = this.props;
    const current = present(this.current, 'the pointer a saved space is carried from');
    const saved = present(current.spaces?.[name], `space ${name}'s saved record`);
    const dir = state.channelDir(channel);
    if ((saved.increments !== undefined) !== (this.props.increments === true))
      return {
        reason: 'write_failed',
        error: new Error(
          `space ${name} was saved ${saved.increments === undefined ? 'whole' : 'in increments'} and the channel's files are now saved ${this.props.increments === true ? 'in increments' : 'whole'}: it is carried only once its first member makes it`,
        ),
      };
    if (saved.increments === undefined) {
      await gen.carrySpaceTar(name, state.stream(state.spacePath(dir, current, name)), saved.files);
      return {};
    }
    // Held, when its restore re-timed it (spaceRestored), else as saved: either names only generations the pointer keeps.
    const index =
      this.spaceIndexes.get(name) ??
      present(await state.readSpaceIndex(dir, current, name), `space ${name}'s saved index`);
    await gen.writeFilesIndex(index, name);
    return {};
  }

  /** A team space's last promoted index (R29): held from the last promotion or restore, else read from the pointer. */
  private async previousSpaceIndex(name: string): Promise<SavedFilesIndex | undefined> {
    const held = this.spaceIndexes.get(name);
    if (held !== undefined) return held;
    const { state, channel } = this.props;
    const current = this.current;
    return current?.spaces?.[name] === undefined
      ? undefined
      : await state.readSpaceIndex(state.channelDir(channel), current, name);
  }

  /** A team space saved whole (R29): its snapshot under the channel's lock, within the space's own bounds. */
  private async writeSpaceWhole(
    gen: GenerationWriter,
    space: PrivateSpaceSpec,
    signal: AbortSignal,
  ): Promise<WriteFailure | undefined> {
    const { channel, files } = this.props;
    let plan: SnapshotPlan | undefined;
    let taken: Awaited<ReturnType<FileSpaces['snapshot']>> | undefined;
    const result = await gen.writeSpaceTar(
      space.name,
      { maxFiles: space.entries, maxBytes: space.bytes, maxEntries: space.entries },
      async (push) => {
        taken = await files.snapshot(
          channel,
          (given) => {
            plan = given;
            return async (chunk) => ((await push(chunk)) === undefined ? 'more' : 'stop');
          },
          signal,
          space.name,
        );
      },
    );
    const done = taken;
    if (done === undefined || !done.ok || plan === undefined)
      return {
        reason: signal.aborted ? 'timeout' : 'copy_failed',
        error: new Error(done === undefined || done.ok ? 'no snapshot was taken' : done.detail),
      };
    if (!result.ok)
      return { reason: result.reason, error: new Error(`space ${space.name}: ${result.entry}: ${result.detail}`) };
    return undefined;
  }

  /** Whether the generation the channel resumed from holds its files whole, in `files.tar`, and not in increments. */
  private savedWhole(): boolean {
    const pointer = this.props.pointer;
    return pointer?.assets.files !== undefined && pointer.filesIncrements === undefined;
  }

  /**
   * Writes the files asset into `gen`, under the channel's snapshot lock (agent-files R15: every upload of this run
   * no posted message named is left out, its records with it — the space tells which under its lock, before the
   * first byte); the failure (without `asset`, which the caller already knows), or undefined once written.
   */
  private async writeFilesAsset(
    gen: GenerationWriter,
    signal: AbortSignal,
  ): Promise<
    { readonly reason: 'timeout' | 'invalid_entry' | 'over_bound' | 'copy_failed'; readonly error: unknown } | undefined
  > {
    const { channel } = this.props;
    let plan: SnapshotPlan | undefined;
    let taken: Awaited<ReturnType<FileSpaces['snapshot']>> | undefined;
    const result = await gen.writeTar(
      'files',
      FILES_BOUNDS,
      async (push) => {
        taken = await this.props.files.snapshot(
          channel,
          (given) => {
            plan = given;
            return async (chunk) => ((await push(chunk)) === undefined ? 'more' : 'stop');
          },
          signal,
        );
      },
      { skip: (name) => plan?.skip(name) ?? false },
    );
    // The snapshot's own outcome first (the s1 review's R1-DESIGN-004): a copy that died mid-stream ends the
    // archive early, so the packer would fail invalid_entry and name the stream — losing the snapshot's exit and
    // detail (§11). The normaliser's own verdict counts only once the copy itself succeeded.
    const done = taken;
    if (done === undefined || !done.ok || plan === undefined)
      return {
        reason: signal.aborted ? 'timeout' : 'copy_failed',
        error: new Error(done === undefined || done.ok ? 'no snapshot was taken' : done.detail),
      };
    if (!result.ok) return { reason: result.reason, error: new Error(`${result.entry}: ${result.detail}`) };
    await gen.writeFilesTable(plan.table);
    // The returned files by their ids, so a reply's file downloads again after a restart (image-generation R39, the
    // owner, 2026-12-06): before, a whole save kept the bytes but not the ids, and every earlier reply's file was gone.
    if (plan.returned.length > 0) await gen.writeFilesReturned(plan.returned);
    return undefined;
  }
}

/**
 * A persisted channel's saved file space (agent-files R15), for the space its team's first member creates or an
 * empty one: its `channel/` tar, streamed from the stored file, and its file table; undefined when none is saved.
 * Files saved in increments (docs/plans/archive/film-crew.md R34) are restored from their index, in bounded archives, with
 * the saved bounds and returned files (increments.ts).
 */
export async function savedFiles(
  state: StateStore,
  pointer: ChannelPointer | undefined,
  channel: string,
  /** The most bytes of files one archive of a restore in increments holds: `C`, unless a test gives a smaller one. */
  archiveBytes?: number,
): Promise<SpaceFill | undefined> {
  if (pointer?.assets.files === undefined) return undefined;
  const dir = state.channelDir(channel);
  const index = await state.readFilesIndex(dir, pointer);
  const { returned, deleted } = await withoutDeleted(state, channel, await state.readFilesReturned(dir, pointer));
  const removing = deleted.length === 0 ? {} : { deleted };
  // An attachment deleted from the saved state leaves its file-table record out with it (R16).
  const gone = new Set(deleted.map((each) => `/channel/${each.path}`));
  const table = (await state.readFilesTable(dir, pointer)).filter((record) => !gone.has(record.path));
  if (index !== undefined)
    return {
      ...incrementalFill({
        state,
        dir,
        index,
        table,
        returned,
        ...(archiveBytes === undefined ? {} : { archiveBytes }),
      }),
      ...removing,
    };
  const path = state.assetPath(dir, pointer, 'files');
  return {
    archive: async function* () {
      yield* state.stream(path);
    },
    table,
    returned,
    ...removing,
  };
}

/**
 * The saved returned files without those deleted from the saved state (docs/plans/archive/files-delete-rename.md R17), and the
 * places a fill removes once its archives are copied in: each entry's whose saved records all have its sha256 (R16's
 * rule; the fill checks a root file's size), a record another entry deletes left out of that judgement — so a file
 * written again and both its records deleted is removed whichever bytes were saved (the short review of 2026-12-06,
 * CR-M1). Every entry none of whose ids is saved is dropped first, never applied.
 */
async function withoutDeleted(
  state: StateStore,
  channel: string,
  saved: readonly SavedReturnedFile[],
): Promise<{ readonly returned: SavedReturnedFile[]; readonly deleted: { path: string; size: number }[] }> {
  const entries = await state.updateFilesDeleted(channel, (each) => filesDeletedHeld(each, saved));
  const ids = new Set(entries.flatMap((entry) => entry.ids));
  const placeOf = (r: SavedReturnedFile): string => (r.folder === undefined ? r.name : `${r.folder}/${r.name}`);
  const judged = (entry: FilesDeletedEntry): boolean =>
    saved
      .filter((r) => placeOf(r) === entry.path && (entry.ids.includes(r.id) || !ids.has(r.id)))
      .every((r) => r.sha256 === entry.sha256);
  return {
    returned: saved.filter((r) => !ids.has(r.id)),
    deleted: entries.filter(judged).map(({ path, size }) => ({ path, size })),
  };
}

/**
 * A persisted channel's saved team space (model-training-team R29), for the space its first member makes or an empty
 * one: its `channel/` tar streamed from the stored file, or its index's files in bounded archives (film-crew R34);
 * undefined when the pointer saves no space of that name. It holds no file table and no returned files.
 */
export async function savedSpaceFill(
  state: StateStore,
  pointer: ChannelPointer | undefined,
  channel: string,
  name: string,
  archiveBytes?: number,
): Promise<SpaceFill | undefined> {
  if (pointer?.spaces?.[name] === undefined) return undefined;
  const dir = state.channelDir(channel);
  const index = await state.readSpaceIndex(dir, pointer, name);
  if (index !== undefined)
    return incrementalFill({
      state,
      dir,
      index,
      table: [],
      returned: [],
      space: name,
      ...(archiveBytes === undefined ? {} : { archiveBytes }),
    });
  const path = state.spacePath(dir, pointer, name);
  return {
    archive: async function* () {
      yield* state.stream(path);
    },
    table: [],
  };
}

/** The board a persisted channel resumes from (R14), or undefined when none is saved. A malformed one is StateStoreCorrupt. */
export async function savedBoard(
  state: StateStore,
  pointer: ChannelPointer | undefined,
  channel: string,
): Promise<BoardSnapshot | undefined> {
  if (pointer?.assets.board === undefined) return undefined;
  const dir = state.channelDir(channel);
  const raw = await state.readAsset(dir, pointer, 'board');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    throw new StateStoreCorrupt(state.assetPath(dir, pointer, 'board'), `not JSON (${(error as Error).name})`);
  }
  const board = parsed as { session?: unknown; entries?: unknown };
  const entryOk = (e: unknown): boolean => {
    const o = e as Record<string, unknown> | null;
    return (
      typeof o === 'object' &&
      o !== null &&
      typeof o['id'] === 'number' &&
      typeof o['author'] === 'string' &&
      typeof o['ts'] === 'string' &&
      typeof o['text'] === 'string' &&
      typeof o['session'] === 'number'
    );
  };
  if (
    typeof board.session !== 'number' ||
    !Number.isInteger(board.session) ||
    board.session < 1 ||
    !Array.isArray(board.entries) ||
    !board.entries.every(entryOk)
  ) {
    throw new StateStoreCorrupt(
      state.assetPath(dir, pointer, 'board'),
      'not a board: expected {session, entries: [{id, author, ts, text, session}]}',
    );
  }
  return board as BoardSnapshot;
}

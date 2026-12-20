// The memory of an application's sends (docs/plans/chat.md step 9; R17, R42; design 5.16): a send of a message that names a
// `key` posts one message, however many times the page sends it. A repeat of a posted message, with the same text, is
// answered with that message and posts nothing; a repeat of one still being sent waits for it and is answered likewise;
// a send that failed leaves nothing behind, so the same key may be tried again; the same key with other text is refused.
// What makes a repeat the same send is its text, its `thread` and its `to` (R44): another of any of them is refused too,
// and an attachment is not compared, since the page may upload it anew.
//
// A key is scoped to a channel and a user: two users may use one key. A channel remembers its last SEND_KEYS_MAX posted
// keys while the daemon runs, the oldest posted forgotten first (a repeat does not renew a key), and of a send's text,
// thread and `to` it holds only one SHA-256. A message is held without its text (the repeat that is answered with it has the same text, which the
// hash proves), and the key itself is held in memory alone: no key and no text reaches a log, a transcript or an address
// from here, and the refusal's words name neither.

import { createHash } from 'node:crypto';

import type { ConversationMessage } from '../../shared/protocol.js';

/** The most keys a channel remembers once posted (R42); the 1,001st posted makes the oldest forgotten. */
export const SEND_KEYS_MAX = 1_000;

/** A key was used for a message with other text, thread or `to`: refused, 409 `key_reused`, nothing posted. */
export class KeyReused extends Error {
  readonly reason = 'key_reused';

  constructor() {
    super('key: this key was used for another message on this channel; a new message needs a new key');
    this.name = 'KeyReused';
  }
}

/** A posted message as it is remembered: all of it but its text, which the repeat that is answered with it brings again. */
export type PostedSend = Omit<ConversationMessage, 'text'>;

/** What a send that is new does with its outcome: it posted, or it ended without posting. */
export interface SendHold {
  /** The message was posted: remembered under its key, and the sends that waited for it are woken. Once. */
  posted(message: ConversationMessage): void;
  /** The send ended without posting (a refusal, a failure, a hang-up): forgotten, and the sends that waited are woken. */
  failed(): void;
}

/** What `begin` found for a send. */
export type Begun =
  /** Nothing is remembered of this key: the caller sends, and settles the hold. */
  | { readonly kind: 'new'; readonly hold: SendHold }
  /** A message was posted for this key and text: the caller answers with it and posts nothing. */
  | { readonly kind: 'posted'; readonly message: PostedSend }
  /** A send of this key and text is under way: the caller waits for it to settle, then asks again. */
  | { readonly kind: 'held'; readonly settled: Promise<void> };

/** One send under way: its text's hash, and the sends waiting for it. */
interface InFlight {
  readonly hash: string;
  readonly settled: Promise<void>;
  readonly settle: () => void;
}

/** One channel's memory: what is under way and what was posted, each by the user's key. */
interface ChannelSends {
  readonly inFlight: Map<string, InFlight>;
  /** In the order posted, which a Map keeps: the first is the oldest. */
  readonly posted: Map<string, { readonly hash: string; readonly message: PostedSend }>;
}

/** A posted message without its text, which is all of it that is kept (a repeat brings the text again). */
function withoutText(message: ConversationMessage): PostedSend {
  return Object.fromEntries(Object.entries(message).filter(([field]) => field !== 'text')) as PostedSend;
}

/** What besides its text makes a send the same as another under its key (R44): its thread and the agent it is for. */
export interface SendIdentity {
  readonly thread?: string;
  readonly to?: string;
}

/** A user's key on a channel, the one string the maps are keyed by: the NUL cannot be in either. */
const scopeOf = (user: string, key: string): string => `${user}\u0000${key}`;

/** The one SHA-256 of what makes a send the same send: its text, its thread and its `to`, each as JSON so none runs into the next. */
const hashOf = (text: string, also: SendIdentity): string =>
  createHash('sha256')
    .update(JSON.stringify([text, also.thread ?? null, also.to ?? null]), 'utf8')
    .digest('hex');

/** The daemon's memory of its channels' posted keys: one instance, shared by every route that posts. */
export class Sends {
  private readonly channels = new Map<string, ChannelSends>();

  /**
   * The state of a send of `text` (with its `also`: the thread and the `to` it carries) under `key` for `user` on
   * `channel`: new (and now held by the caller), already posted, or under way. Throws {@link KeyReused} when the key was
   * used for another text, thread or `to`, whether that send was posted or is still under way. A joiner that is woken asks
   * again, and finds the key posted, or new if the send it waited for failed.
   */
  begin(channel: string, user: string, key: string, text: string, also: SendIdentity = {}): Begun {
    const memory = this.memoryOf(channel);
    const scope = scopeOf(user, key);
    const hash = hashOf(text, also);
    const under = memory.inFlight.get(scope);
    if (under !== undefined) {
      if (under.hash !== hash) throw new KeyReused();
      return { kind: 'held', settled: under.settled };
    }
    const done = memory.posted.get(scope);
    if (done !== undefined) {
      if (done.hash !== hash) throw new KeyReused();
      return { kind: 'posted', message: done.message };
    }
    return { kind: 'new', hold: this.hold(channel, memory, scope, hash) };
  }

  private memoryOf(channel: string): ChannelSends {
    const known = this.channels.get(channel);
    if (known !== undefined) return known;
    const made: ChannelSends = { inFlight: new Map(), posted: new Map() };
    this.channels.set(channel, made);
    return made;
  }

  private hold(channel: string, memory: ChannelSends, scope: string, hash: string): SendHold {
    const wake = Promise.withResolvers<undefined>();
    const flight: InFlight = {
      hash,
      settled: wake.promise,
      settle: () => {
        wake.resolve(undefined);
      },
    };
    memory.inFlight.set(scope, flight);
    let settled = false;
    /** Takes the send out of flight and wakes its joiners, once. */
    const settle = (): void => {
      settled = true;
      memory.inFlight.delete(scope);
      flight.settle();
    };
    return {
      posted: (message) => {
        if (settled) throw new Error('a send was already settled: it cannot be posted');
        const kept = withoutText(message);
        // The oldest posted is forgotten when this makes more than the bound.
        memory.posted.set(scope, { hash, message: kept });
        const oldest = memory.posted.keys().next().value;
        if (memory.posted.size > SEND_KEYS_MAX && oldest !== undefined) memory.posted.delete(oldest);
        settle();
      },
      failed: () => {
        if (settled) return;
        settle();
        // A channel whose every send failed holds nothing, and is not kept.
        if (memory.inFlight.size === 0 && memory.posted.size === 0 && this.channels.get(channel) === memory)
          this.channels.delete(channel);
      },
    };
  }
}

// The replies being written now (docs/plans/chat.md; part 3 tasks, 1.6, T5b): by person, then chat, the reply's id and the
// controller that stops it. One reply at a time per agent, since deliveries are serial; T18's loop adds a reply when it
// begins and removes it in its `finally`, T8's stop route stops one, and its delete asks whether a chat is answering. The
// read routes show a reply answering while it is live and its end is not yet saved (leftover 35, R240): the store has it
// done once it is finished, but a crash before its save answers would lose it.
//
// Loaded by `node --experimental-strip-types` (api.ts reaches it through the routes): no enum, no parameter property.

/** One reply being written: its id, the controller whose abort stops it, and whether its end is saved. */
interface Writing {
  readonly replyId: string;
  readonly controller: AbortController;
  saved: boolean;
}

export class Live {
  /** By user, then chat. */
  readonly #replies = new Map<string, Map<string, Writing>>();

  /** A reply begun in a chat; a second while one is live in the same chat is a defect, and throws. */
  add(user: string, chat: string, replyId: string, controller: AbortController): void {
    const chats = this.#replies.get(user) ?? new Map<string, Writing>();
    const live = chats.get(chat);
    if (live !== undefined) throw new Error(`a reply is already being written in that chat (${live.replyId})`);
    chats.set(chat, { replyId, controller, saved: false });
    this.#replies.set(user, chats);
  }

  /** The reply's end: forgotten only when it is the reply live in the chat. */
  remove(user: string, chat: string, replyId: string): void {
    const chats = this.#replies.get(user);
    if (chats?.get(chat)?.replyId !== replyId) return;
    chats.delete(chat);
    if (chats.size === 0) this.#replies.delete(user);
  }

  /** Stops the reply live in the chat, or only the reply `replyId` when given: whether one was stopped. */
  stop(user: string, chat: string, replyId?: string): boolean {
    const live = this.#replies.get(user)?.get(chat);
    if (live === undefined || (replyId !== undefined && live.replyId !== replyId)) return false;
    live.controller.abort();
    return true;
  }

  /** The id of the reply being written in the chat, if one is. */
  answering(user: string, chat: string): string | undefined {
    return this.#replies.get(user)?.get(chat)?.replyId;
  }

  /**
   * The reply's end is saved, or its save is over: from here a read shows it as the store has it. Only when it is the reply
   * live in the chat; it stays live, for the delete's busy check, until its delivery is over.
   */
  saved(user: string, chat: string, replyId: string): void {
    const live = this.#replies.get(user)?.get(chat);
    if (live?.replyId === replyId) live.saved = true;
  }

  /** The id of the reply live in the chat whose end is not yet saved, if one is: what a read shows answering. */
  unsaved(user: string, chat: string): string | undefined {
    const live = this.#replies.get(user)?.get(chat);
    return live === undefined || live.saved ? undefined : live.replyId;
  }
}

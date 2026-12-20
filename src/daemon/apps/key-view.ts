// One view of the daemon's two stores of application keys (chat part 2, T7; S-j, N3): the local keys a page on this Mac
// trades an opening code for (keys.ts), and the keys of a signed-in website session (session-keys.ts). The server's
// check finds a key here, and every stream and call in flight under one listens here for its end. A listener of a
// session key is the session store's to tell; asked of the local store, which holds no such id, it would be told at the
// next microtask that the key had ended, and every stream and call under a session key would end as it began.

import type { AppKey, AppKeys } from './keys.js';
import type { SessionKeys } from './session-keys.js';

export class KeyView {
  constructor(
    private readonly local: Pick<AppKeys, 'find' | 'onEnd' | 'end'>,
    private readonly sessions: Pick<SessionKeys, 'find' | 'originOf' | 'onEnd' | 'end' | 'holds'>,
  ) {}

  /**
   * The key `secret` is, local or a session's, or undefined for none that works now. A session's key works from its own
   * origin alone (R131): the relay's with `origin` null (no Origin header), a page's with exactly its page's; from any
   * other it is no key, and is not counted as a use of its application (security review 1, issue 5). A local key is
   * found whatever the origin, as it always was (the guard holds its requests to this server's own). Each store looks up
   * a digest, so how long either takes says nothing of how near a guess came.
   */
  find(secret: string, origin: string | null): AppKey | undefined {
    const local = this.local.find(secret);
    if (local !== undefined) return local;
    return this.sessions.originOf(secret) === origin ? this.sessions.find(secret) : undefined;
  }

  /**
   * Runs `ended` once when the key `id` ends, and returns what stops the listening: the session store's for a key it
   * holds, the local store's for any other. An id neither holds, a session key that has ended among them, is told at
   * the next microtask, as the local store tells it.
   */
  onEnd(id: string, ended: () => void): () => void {
    return this.sessions.holds(id) ? this.sessions.onEnd(id, ended) : this.local.onEnd(id, ended);
  }

  /** Ends the key `id` in whichever store holds it; an id neither holds is ignored. */
  end(id: string): void {
    if (this.sessions.holds(id)) this.sessions.end(id);
    else this.local.end(id);
  }
}

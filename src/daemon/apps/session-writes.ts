// The writes in flight under a website session's keys (docs/plans/chat.md, Part 2, T11's fix round; R183, R237): each
// call to an application's API that is not a GET, made under a session key, the page's straight to this server or the
// relay's, is held here while it runs, with the way to end it. When the website's input goes (`watch`) or its switch
// (`off`), every one is ended at once with the failure that says what it asked may already have been done, as the
// relay's own cut of its calls says (`ApiRelay.cutWrites`): its request to the application is cancelled, so a write not
// yet done is not done. A GET is never held, so a read goes on. In memory only; nothing here is a secret.

import type { ApiFailure } from './api-calls.js';

/** Ends one write in flight with `failure`. */
type Cut = (failure: ApiFailure) => void;

export class SessionWrites {
  private readonly running = new Set<Cut>();

  /** Holds a write while it runs: `cut` ends it. The returned function lets it go, once it is over however it ended. */
  hold(cut: Cut): () => void {
    this.running.add(cut);
    return () => {
      this.running.delete(cut);
    };
  }

  /** Ends every write held now with `failure`, each once; a write held while this runs is not among them. */
  cutAll(failure: ApiFailure): void {
    const now = [...this.running];
    this.running.clear();
    now.forEach((cut) => {
      cut(failure);
    });
  }

  /** How many writes are held now. */
  count(): number {
    return this.running.size;
  }
}

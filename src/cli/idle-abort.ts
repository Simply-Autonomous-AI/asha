// The CLI's one bound on a stream that goes quiet (PRINCIPLES §11: every remote call is bounded): an AbortController
// aborted when `reset` has not been called for `idleMs`, or when an outer signal aborts. Its own module, so commands.ts,
// files.ts and state.ts share one copy (the round-1 code review of 2026-11-05, R1-DESIGN-002: two copies and four
// inlined ones had begun to drift); commands.ts and files.ts import each other, so neither could hold it for the other.

/** An abort controller, its idle timer and the outer signal's listener, until `dispose`. */
export interface IdleAbort {
  readonly controller: AbortController;
  /** Called on every chunk or event of the stream: restarts the idle timer. */
  reset(): void;
  /** Stops the idle timer and detaches from the outer signal. Always called, in a `finally`. */
  dispose(): void;
}

/**
 * An AbortController aborted when `reset` has not been called for `idleMs`, or when `outer` aborts. `outer` is
 * named at every call, `undefined` too, so each says whether an interrupt ends its stream: a channel's stop does
 * not take one, since it is what an interrupted workflow runs to stop its team (commands.ts runWorkflow). Its own
 * function, never inlined: a nested closure defined directly in a function's body inflates that function's own
 * cognitive complexity far past what its statements alone would (measured for runCli's ctx, 2026-10-13).
 */
export function idleAbort(idleMs: number, outer: AbortSignal | undefined): IdleAbort {
  const controller = new AbortController();
  const abandon = () => {
    controller.abort();
  };
  outer?.addEventListener('abort', abandon, { once: true });
  let idle = setTimeout(abandon, idleMs);
  return {
    controller,
    reset() {
      clearTimeout(idle);
      idle = setTimeout(abandon, idleMs);
    },
    dispose() {
      clearTimeout(idle);
      outer?.removeEventListener('abort', abandon);
    },
  };
}

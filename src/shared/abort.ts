// A signal bounded by a timeout and by other signals, that keeps its bound.
//
// `AbortSignal.any([AbortSignal.timeout(ms), …])` holds its sources only weakly. With nothing else holding the timeout
// signal, a garbage collection takes it, and its timer with it, and the composite never aborts: the call it bounds
// waits on a silent peer forever (PRINCIPLES §11). Measured on Node v22.13.1, 2026-10-11: the composite aborted
// without a collection and never after five, and tests/unit/model-gateway.test.ts's embedding timeout failed under
// shuffled orders that put a collection inside its 30 ms. A composite holding its timeout is not enough either: one
// passed through AbortSignal.any again is rebuilt from its sources, and the outer holds them weakly too (the review of
// 049eb99, finding 1). So a timer holds the timeout signal until it has fired, whoever holds the composite.

/** A signal's bound as this module made it: its milliseconds, and the time (`Date.now()`) it ends. */
interface Bound {
  readonly ms: number;
  readonly endsAt: number;
}

/**
 * Each signal boundedSignal and withTimeout made, by its bound: what a timed-out request's log names as its limit
 * (src/agent-sdk/http-fetch.ts). Weak, so it holds no signal alive.
 */
const bounds = new WeakMap<AbortSignal, Bound>();

/**
 * The bound in ms of `signal` as boundedSignal or withTimeout made it — of a composite, the bound of its source that
 * ends first — or undefined for a signal neither made (a caller's own controller).
 */
export function boundOf(signal: AbortSignal): number | undefined {
  return bounds.get(signal)?.ms;
}

/**
 * `AbortSignal.timeout(ms)` for any finite positive bound, rounded up to a whole millisecond: Node throws
 * `ERR_OUT_OF_RANGE` on a fractional delay, and a bound computed from a high-resolution clock is fractional (the
 * website's open of an application failed on Prod, 2026-12-04, from `STATE_BOUND_MS - elapsed`). A bound that is not a
 * finite number above zero is a caller's bug and throws (PRINCIPLES §9). The one place `AbortSignal.timeout` is called:
 * eslint.config.mjs bans it everywhere else.
 */
export function boundedSignal(ms: number): AbortSignal {
  return timeoutOf(ms).signal;
}

/** boundedSignal's signal, with the bound it keeps for boundOf. */
function timeoutOf(ms: number): { readonly signal: AbortSignal; readonly bound: Bound } {
  if (!Number.isFinite(ms) || ms <= 0)
    throw new RangeError(`a timeout bound must be a finite number of ms above 0: ${String(ms)}`);
  const whole = Math.ceil(ms);
  const signal = AbortSignal.timeout(whole);
  const bound = { ms: whole, endsAt: Date.now() + whole };
  bounds.set(signal, bound);
  return { signal, bound };
}

/**
 * A signal that aborts after `timeoutMs` with `AbortSignal.timeout`'s own `TimeoutError`, or as soon as any of
 * `others` aborts, with its reason. The timeout is AbortSignal.timeout's: unaffected by a test's fake timers, and
 * never keeping the process alive.
 */
export function withTimeout(timeoutMs: number, ...others: readonly AbortSignal[]): AbortSignal {
  const { signal: timeout, bound } = timeoutOf(timeoutMs);
  // Held strongly, by an active timer, until just after the timeout has fired: its closure is the only reference it
  // needs. Unref'd, so it never keeps the process alive; under a test's fake timers it simply never runs. Reading
  // `timeout.aborted` (rather than a bare `void timeout`) is what makes the closure hold the reference, without a
  // `void` operator discarding anything.
  const hold = setTimeout(() => {
    if (timeout.aborted) return;
  }, timeoutMs + 1_000);
  hold.unref();
  if (others.length === 0) return timeout;
  const composite = AbortSignal.any([timeout, ...others]);
  const first = others
    .map((s) => bounds.get(s))
    .filter((b): b is Bound => b !== undefined)
    .reduce((a, b) => (b.endsAt < a.endsAt ? b : a), bound);
  bounds.set(composite, first);
  return composite;
}

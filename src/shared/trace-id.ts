// The one trace ID of a conversation (docs/plans/archive/otel-traces.md). Its own module since docs/plans/archive/portal.md R15:
// it needs node:crypto, and protocol.ts, which the portal's page loads, imports no node: module.

import { createHash } from 'node:crypto';

/**
 * The one trace ID of a conversation, shared by every span in it — the
 * agents' and the daemon's: the first 32 hex characters of
 * sha256("asha.trace\0" + conversation). The only implementation; both
 * sides import it.
 */
export function traceIdFor(conversation: string): string {
  return traceIdFromDigest(createHash('sha256').update(`asha.trace\0${conversation}`, 'utf8').digest('hex'));
}

/** The trace ID of a sha256 hex digest: its first 32 characters; all zeros refused, invalid in W3C trace context. */
export function traceIdFromDigest(hex: string): string {
  const id = hex.slice(0, 32);
  // A 2^-128 event, but never sent if it happens.
  if (/^0+$/.test(id)) throw new Error(`the digest ${JSON.stringify(hex)} has an all-zero trace id`);
  return id;
}

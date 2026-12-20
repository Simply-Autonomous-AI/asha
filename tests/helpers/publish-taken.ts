// AppSync's answer to a publish, for the stand-ins that speak its protocol: `publish_success` names each event it took
// in `successful`, `{identifier, index}` each (its WebSocket protocol page's example, read 2026-12-11). A stand-in that
// named none would be one that took none, which the daemon logs as `cloud.publish_failed` `partial`.

/** The `successful` list of an answer that takes every event of the publish `message`. */
export function taken(
  message: Readonly<Record<string, unknown>>,
): { readonly identifier: string; readonly index: number }[] {
  return (message['events'] as readonly unknown[]).map((_event, index) => ({
    identifier: `${String(message['id'])}-${String(index)}`,
    index,
  }));
}

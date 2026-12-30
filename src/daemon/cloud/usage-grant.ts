// What a binding allows of the usage figures (plan server, "Fleet Readings, Settings And Memory" R5): read at each
// window's close, before every send and at the relay's grant event, from the telemetry switch, the bound host id and the
// agreement text in force for it. Nothing here writes or logs; a failed read throws to the caller, which logs it.

import type { StoredAgreement } from './agreement-number.js';
import { agreementAccepted, HELD_TEXT } from './agreement-number.js';
import type { Grant } from './recent-points.js';

export interface UsageGrantProps {
  /** `asha --cloud telemetry`'s switch as the relay last read it. */
  readonly telemetryOn: () => boolean;
  /** The bound host id now, or none where the server is unbound. */
  readonly hostId: () => Promise<string | undefined>;
  /** The text in force for a host id: `UsageAgreement.text` (host-facts.ts). */
  readonly text: (hostId: string) => Promise<StoredAgreement | null>;
}

/** R5, R14: whether the usage figures may be reported: telemetry on and the stored text agreed. The one rule of both readers. */
export function mayReport(telemetryOn: boolean, text: StoredAgreement | null): boolean {
  return telemetryOn && agreementAccepted(text);
}

/**
 * The grant reader: `null` where unbound; else `report` (telemetry on and the agreement agreed) and `held` (the text is
 * 5 or later), for the bound host id.
 */
export function usageGrant(props: UsageGrantProps): () => Promise<Grant | null> {
  return async () => {
    const hostId = await props.hostId();
    if (hostId === undefined) return null;
    const text: StoredAgreement | null = await props.text(hostId);
    return {
      hostId,
      report: mayReport(props.telemetryOn(), text),
      held: agreementAccepted(text, HELD_TEXT),
    };
  };
}

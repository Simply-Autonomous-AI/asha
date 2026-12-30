// What an owner's page may be told of the settings beyond today's `switches` frame (plan server, "Fleet Readings,
// Settings And Memory", R14 to R16): whether the hardware notice is agreed, the whole agreement text in force for the
// usage figures, and which of the eleven sources could not be read. The sources' reading is `switchesReader`'s
// (switches.ts); here are the two new sources, the `unread` bitmask and the shaping of a frame for one session, which
// sends the three keys together only to a session whose page named `settings` and otherwise today's frame, byte for byte.
// The roles are not decided here: `readsOf` lets only an owner's session name `settings`, and an operator's session is
// sent no `switches` frame at all.

import { storedAgreementText, type StoredAgreement } from './agreement-number.js';
import { HARDWARE_NOTICE_NUMBER, type HostFactsFile, type UsageAgreement } from './host-facts.js';
import type { Switches } from './relay-frames.js';
import type { Reads } from './session-telemetry.js';
import { mayReport } from './usage-grant.js';

/** The sources `unread`'s bits stand for, bit 0 first (R14, the contract's table). */
export const UNREAD_ORDER = [
  'telemetry',
  'sharing',
  'channels',
  'files',
  'apps',
  'inference',
  'thumbs',
  'manage',
  's3put',
  'hardware',
  'usage',
] as const;
export type SettingSource = (typeof UNREAD_ORDER)[number];

/** The bitmask of the sources named: bit `n` is set where `UNREAD_ORDER[n]` is among them. */
export function unreadMask(names: readonly SettingSource[]): number {
  return UNREAD_ORDER.reduce((mask, name, bit) => (names.includes(name) ? mask + 2 ** bit : mask), 0);
}

/** R14: whether `host-facts.json` holds the hardware notice in force for this host id; another host's file reads as no. */
export function hardwareAgreed(
  hostId: () => Promise<string | undefined>,
  files: Pick<HostFactsFile, 'stored'>,
): () => Promise<boolean> {
  return async () => {
    const id = await hostId();
    return id !== undefined && (await files.stored(id))?.notice === HARDWARE_NOTICE_NUMBER;
  };
}

/**
 * R14, decided FM-E04-S01-T01 2026-12-21: the agreement text in force for the usage figures, 0 for none. Telemetry is
 * checked first: off, the answer is 0 and nothing is read. On, `text` reads the stored text for the bound host id and
 * {@link mayReport} (the grant's rule) decides; a read that rejects, a corrupt file among them, rejects here, so the
 * reader sets the `usage` unread bit and sends 0.
 */
export function usageInForce(props: {
  readonly telemetryOn: () => boolean;
  readonly hostId: () => Promise<string | undefined>;
  readonly text: (hostId: string) => Promise<StoredAgreement | null>;
}): () => Promise<number> {
  return async () => {
    if (!props.telemetryOn()) return 0;
    const id = await props.hostId();
    if (id === undefined) return 0;
    const stored = await props.text(id);
    return stored !== null && mayReport(true, stored) ? Number(storedAgreementText(stored)) : 0;
  };
}

/**
 * The two sources the composition root gives `switchesReader` (R14), made together so that each is wired to its own
 * key: `hardware` from `host-facts.json`, `usage` from the agreement text in force while telemetry is on.
 */
export function settingsSources(props: {
  readonly telemetryOn: () => boolean;
  readonly hostId: () => Promise<string | undefined>;
  readonly facts: Pick<HostFactsFile, 'stored'>;
  readonly texts: Pick<UsageAgreement, 'strictText'>;
}): { readonly hardware: () => Promise<boolean>; readonly usage: () => Promise<number> } {
  return {
    hardware: hardwareAgreed(props.hostId, props.facts),
    usage: usageInForce({
      telemetryOn: props.telemetryOn,
      hostId: props.hostId,
      text: (id) => props.texts.strictText(id),
    }),
  };
}

/**
 * R15: the frame as one session is sent it. A session whose page named `settings` is sent `hardware`, `usage` and
 * `unread` together; any other is sent today's eleven fields and none of the three.
 */
export function shapeSwitches(switches: Switches, reads: Reads): Switches {
  if (reads.has('settings')) return switches;
  const today: { -readonly [K in keyof Switches]?: Switches[K] } = { ...switches };
  delete today.hardware;
  delete today.usage;
  delete today.unread;
  return today as Switches;
}

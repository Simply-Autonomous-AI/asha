/**
 * The host's time zone, given to every agent container as `TZ` (AgentEnv.timeZone), so that an agent's clock reads the
 * server's local time and date, not UTC (the owner, 2026-12-19: Chat answered a question about the weather for another
 * date; its container ran on UTC, so from 18:00 to 24:00 Central "today" was tomorrow). Node in an agent image honours
 * `TZ` from its own ICU data, with no zoneinfo files (node:alpine, 2026-12-19), and resolves no zone at all for a name it
 * does not know: so only a name this daemon's own runtime accepts is passed, and anything else is UTC, which the agent then
 * names as its zone.
 */

/** An IANA zone name as `TZ` may carry it: "America/Chicago", "UTC", "Etc/GMT+6"; never a path, a space or a POSIX rule. */
// https://regex101.com/?flavor=javascript&regex=%5E%5BA-Za-z%5D%5BA-Za-z0-9_%2B-%5D*%28%3F%3A%2F%5BA-Za-z0-9_%2B-%5D%2B%29*%24&testString=America%2FChicago%0AUTC%0AEtc%2FGMT%2B6%0A%2Fetc%2Flocaltime%0ACST6CDT%2C%2BM3%0A..%2Fx
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;
/** The longest zone name passed: the longest in the IANA database is 32 characters. */
const MAX_ZONE_CHARS = 64;
/** What a container is given when the host names no zone this runtime knows. */
export const FALLBACK_TIME_ZONE = 'UTC';

/** Whether `zone` is a name this runtime knows: it formats a date in it without a RangeError. */
function known(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0);
    return true;
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
}

/** Why a value is not a zone this runtime can use (`zoneProblem`); never the value itself. */
type ZoneProblem = 'not-a-string' | 'too-long' | 'form' | 'unknown';

/**
 * Why `value` is not a usable zone name, or undefined when it is: not a string, over 64 characters, not of the zone form,
 * `Etc/Unknown` (the name a runtime gives when it resolved none) or not known to this runtime's `Intl`. The one check
 * the container's `TZ` and a person's `timeZone` (docs/plans/chat-vera.md R3) are both held to.
 */
export function zoneProblem(value: unknown): ZoneProblem | undefined {
  if (typeof value !== 'string') return 'not-a-string';
  if (value.length > MAX_ZONE_CHARS) return 'too-long';
  if (!ZONE_NAME.test(value)) return 'form';
  if (value === 'Etc/Unknown' || !known(value)) return 'unknown';
  return undefined;
}

/** The zone a container is given for the host's resolved zone `resolved`, and whether it is the host's own. */
export function containerTimeZone(resolved: string | undefined): { readonly zone: string; readonly host: boolean } {
  return resolved !== undefined && zoneProblem(resolved) === undefined
    ? { zone: resolved, host: true }
    : { zone: FALLBACK_TIME_ZONE, host: false };
}

/** The zone this daemon's process resolves: the host's, or undefined when its runtime resolves none. */
export function hostResolvedTimeZone(): string | undefined {
  // Typed as a string, but undefined at run time when TZ names an unknown zone: containerTimeZone takes either.
  const resolved: string | undefined = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone;
  return resolved;
}

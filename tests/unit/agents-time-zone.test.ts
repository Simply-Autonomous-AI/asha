// The host's time zone given to agent containers as TZ (src/daemon/agents/time-zone.ts; the owner, 2026-12-19: Chat's
// container ran on UTC, so from 18:00 to 24:00 Central its note called tomorrow "today"). Only a zone name this runtime
// knows is passed; anything else is UTC, which the agent then names. A Node process given that TZ, as an agent image's is,
// reads its clock in it, and Chat's note gives the host's local date: 23:00 on a Saturday in Chicago is that Saturday.

import { spawnSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { sentNote } from '../../images/chat/src/answer.js';
import { FALLBACK_TIME_ZONE, containerTimeZone, hostResolvedTimeZone } from '../../src/daemon/agents/time-zone.js';

/** 05:00 UTC on Sunday 20 December 2026: 23:00 on Saturday 19 December in Chicago (UTC−6 in winter). */
const LATE_SATURDAY_IN_CHICAGO = '2026-12-20T05:00:00.000Z';

/** The zone a child Node process resolves when started with `TZ` set to `zone`: what an agent image's Node reads. */
function zoneOfAProcessWith(zone: string): string {
  const child = spawnSync(
    process.execPath,
    ['-e', "process.stdout.write(String(new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone))"],
    { env: { TZ: zone }, encoding: 'utf8', timeout: 10_000 },
  );
  expect(child.status).toBe(0);
  return child.stdout;
}

describe('containerTimeZone: the host zone an agent container is given', () => {
  it('passes a zone name this runtime knows, as the host resolved it', () => {
    expect(containerTimeZone('America/Chicago')).toEqual({ zone: 'America/Chicago', host: true });
    expect(containerTimeZone('Asia/Kolkata')).toEqual({ zone: 'Asia/Kolkata', host: true });
    expect(containerTimeZone('UTC')).toEqual({ zone: 'UTC', host: true });
    expect(containerTimeZone('Etc/GMT+6')).toEqual({ zone: 'Etc/GMT+6', host: true });
  });

  it('gives UTC, said as not the host’s, for no zone, an unknown one, a path, a POSIX rule or an overlong name', () => {
    const fallback = { zone: FALLBACK_TIME_ZONE, host: false };
    expect(FALLBACK_TIME_ZONE).toBe('UTC');
    [
      undefined,
      '',
      'Etc/Unknown',
      'Mars/Olympus',
      '/etc/localtime',
      'CST6CDT,M3.2.0,M11.1.0',
      `A/${'b'.repeat(64)}`,
    ].forEach((resolved) => {
      expect(containerTimeZone(resolved), String(resolved)).toEqual(fallback);
    });
  });

  it('reads the zone this daemon’s process resolves', () => {
    expect(hostResolvedTimeZone()).toBe(new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone);
  });

  it('a Node process given the host’s TZ reads its clock in it, so the note gives the host’s local date, not UTC’s', () => {
    const given = containerTimeZone('America/Chicago').zone;
    const zone = zoneOfAProcessWith(given);
    expect(zone).toBe('America/Chicago');
    // 23:00 on Saturday in Chicago is already Sunday in UTC: the note says Saturday, the host's today.
    expect(sentNote(new Date(LATE_SATURDAY_IN_CHICAGO), zone)).toMatch(
      /^\(Sent Saturday, 19 December 2026 \(2026-12-19\), 23:00 America\/Chicago, by this server's clock;/u,
    );
    // The same moment in a container that runs on UTC, as every agent did before: Sunday, the next day.
    expect(sentNote(new Date(LATE_SATURDAY_IN_CHICAGO), zoneOfAProcessWith('UTC'))).toMatch(
      /^\(Sent Sunday, 20 December 2026 \(2026-12-20\), 05:00 UTC, /u,
    );
  });
});

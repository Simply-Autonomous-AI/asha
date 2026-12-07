// The portal's daemon-side pieces at unit speed (docs/plans/archive/portal.md R2, R6): a file's content type by its extension,
// an unknown one refused; and PortalErrorLog's bounded logging of the page's failure reports — the first ten of a
// window logged at error, the rest counted and their count logged at warn when the window ends or at `flush`, whichever
// comes first, a window's timer firing after a flush logging nothing again. The integration suite drives the same log
// through the daemon's route (tests/integration/portal-serve.test.ts); the code review of text-to-image step 4's
// R1-COVERAGE-001 found those lines counted by no unit test.

import { describe, expect, it } from 'vitest';

import {
  PORTAL_MODULES,
  PORTAL_STATIC_FILES,
  PortalErrorLog,
  portalContentType,
} from '../../src/daemon/portal/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

describe('a portal file’s content type (R2)', () => {
  it('each allow-listed file has its type; any other extension throws naming the file', () => {
    expect(
      [...PORTAL_STATIC_FILES, ...PORTAL_MODULES.slice(0, 1)].map((name) => [name, portalContentType(`/p/${name}`)]),
    ).toEqual([
      ['index.html', 'text/html; charset=utf-8'],
      ['portal.css', 'text/css; charset=utf-8'],
      ['favicon.svg', 'image/svg+xml'],
      ['app-shell.css', 'text/css; charset=utf-8'],
      ['logo.svg', 'image/svg+xml'],
      [PORTAL_MODULES[0], 'text/javascript; charset=utf-8'],
    ]);
    expect(() => portalContentType('/p/shot.png')).toThrow("the portal's file /p/shot.png has no content type");
    expect(() => portalContentType('/p/README')).toThrow("the portal's file /p/README has no content type");
  });
});

describe('PortalErrorLog (R6)', () => {
  /** A schedule whose timers the test fires; each cancel recorded. */
  function harness() {
    const logger = new RecordingLogger();
    const timers: { callback: () => void; ms: number; cancelled: boolean }[] = [];
    const log = new PortalErrorLog({
      logger,
      schedule: (callback, ms) => {
        const timer = { callback, ms, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    });
    const report = (n: number) => ({ reason: 'timeout' as const, detail: `/v1/r${String(n)}` });
    /** Each schedule call's delay, and whether it was cancelled. */
    const scheduled = (): [number, boolean][] => timers.map((t) => [t.ms, t.cancelled]);
    return { logger, timers, log, report, scheduled };
  }

  /** The error record of report(n), as R6 fixes it. */
  const logged = (n: number) => ({
    level: 'error',
    event: 'portal.client_error',
    fields: {
      reason: 'timeout',
      detail: `/v1/r${String(n)}`,
      error: new Error(`the portal page reported timeout: /v1/r${String(n)}`),
    },
  });

  it('logs the first ten of a window, counts the 11th and 12th, and logs their count when the window ends', () => {
    const { logger, timers, log, report, scheduled } = harness();
    for (let n = 1; n <= 12; n += 1) log.record(report(n));
    expect([scheduled(), logger.entries]).toEqual([
      [[60_000, false]],
      [logged(1), logged(2), logged(3), logged(4), logged(5), logged(6), logged(7), logged(8), logged(9), logged(10)],
    ]);
    timers[0]?.callback();
    expect(logger.entries.slice(10)).toEqual([
      { level: 'warn', event: 'portal.client_error_dropped', fields: { count: 2 } },
    ]);
    // A new window opens at the next report, with a timer of its own.
    log.record(report(13));
    expect([scheduled(), logger.entries.slice(11)]).toEqual([
      [
        [60_000, false],
        [60_000, false],
      ],
      [logged(13)],
    ]);
  });

  it('flush logs the dropped count at once and cancels the timer; the timer firing late logs nothing again', () => {
    const { logger, timers, log, report, scheduled } = harness();
    for (let n = 1; n <= 11; n += 1) log.record(report(n));
    log.flush();
    expect([scheduled(), logger.entries.slice(10)]).toEqual([
      [[60_000, true]],
      [{ level: 'warn', event: 'portal.client_error_dropped', fields: { count: 1 } }],
    ]);
    timers[0]?.callback();
    expect([scheduled(), logger.entries.length]).toEqual([[[60_000, true]], 11]);
  });

  it('a window with nothing dropped logs no count; flush with no window does nothing', () => {
    const { logger, timers, log, report, scheduled } = harness();
    log.flush();
    log.record(report(1));
    timers[0]?.callback();
    log.flush();
    expect([logger.entries.map((e) => e.event), scheduled()]).toEqual([['portal.client_error'], [[60_000, false]]]);
  });
});

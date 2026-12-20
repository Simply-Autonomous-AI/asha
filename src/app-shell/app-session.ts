// The application page's own key (docs/plans/chat.md R3, step 4): `asha --app` opens the page with a one-time opening
// code in the fragment (`#o=<code>`), never the daemon's key. The page takes the code out of the address before
// anything else can fail, trades it once (`POST /v1/apps/key`, the code as the bearer, no body) for the application key
// of its application and user, and keeps that key in this tab's sessionStorage under `asha.app.<slug>`: a reload finds
// it there and trades nothing; closing the tab drops it; the daemon ending it (twelve hours, or the Mac slept) is a
// 401, which the page answers by saying to open the application again. The code and the key are never written to a
// URL, a log, a title or an error text, and the portal's credential is never in this tab.

import { DaemonClient, LEAVING_HOLD_MS, PageLeaving, PortalFailure, detailOf } from '../portal/client.js';
import { forgetSession } from '../portal/session.js';
import { Routes, userIdProblem, type AppKeyResponse } from '../shared/protocol.js';

/** What an application page holds: its key, and the user it is the key of. */
export interface AppSession {
  readonly key: string;
  readonly user: string;
}

/** An opening code or a key: 64 lowercase hex characters. */
const SECRET = /^[0-9a-f]{64}$/;

/** Every key an application's session is kept under starts with this. */
const STORAGE_PREFIX = 'asha.app.';

/** The key this tab keeps an application's session under. */
function storageKey(slug: string): string {
  return `${STORAGE_PREFIX}${slug}`;
}

/**
 * Lets go of `slug`'s key: the daemon refused `sent` (HTTP 401), so a reload would only send a request bound to fail. The
 * page then says how to open the application, as it does for a tab that never had one. Only when the tab still holds
 * `sent`: the refusal may come after another opening kept a newer key, which is not the one that was refused.
 */
export function forgetAppSession(win: Window, slug: string, sent: string): void {
  if (stored(win, slug)?.key === sent) win.sessionStorage.removeItem(storageKey(slug));
}

/**
 * Takes every other application's key out of the tab. All the applications are served from one origin, so one
 * application's bundle could read another's key from sessionStorage and use it; opening an application leaves its own
 * alone, and a reload finds it.
 */
function forgetOtherApps(win: Window, slug: string): void {
  const names = Array.from({ length: win.sessionStorage.length }, (_, index) => win.sessionStorage.key(index));
  names
    .filter((name): name is string => name !== null && name.startsWith(STORAGE_PREFIX) && name !== storageKey(slug))
    .forEach((name) => {
      win.sessionStorage.removeItem(name);
    });
}

/** What the page says when its key is gone or was never given, and what a refused key says: to open it again. */
export function reopenLine(slug: string): string {
  return `Open this application again with asha --app ${slug}.`;
}

/** The session this tab kept for `slug`, or undefined when it kept none, or what it kept is not one. */
function stored(win: Window, slug: string): AppSession | undefined {
  const text = win.sessionStorage.getItem(storageKey(slug));
  if (text === null) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // Not what this module wrote: dropped, so the page says to open the application again.
    win.sessionStorage.removeItem(storageKey(slug));
    return undefined;
  }
  const held = value as { readonly key?: unknown; readonly user?: unknown } | null;
  if (
    typeof held?.key === 'string' &&
    SECRET.test(held.key) &&
    typeof held.user === 'string' &&
    userIdProblem(held.user, { isDefault: false }) === undefined
  )
    return { key: held.key, user: held.user };
  win.sessionStorage.removeItem(storageKey(slug));
  return undefined;
}

/** What a trade's answer must be for this page: a key of 64 hex, for this application, for a user. */
function sessionOf(answer: AppKeyResponse, slug: string): AppSession | undefined {
  if (answer.app !== slug || !SECRET.test(answer.key)) return undefined;
  return userIdProblem(answer.user, { isDefault: false }) === undefined
    ? { key: answer.key, user: answer.user }
    : undefined;
}

/**
 * The page's session for `slug`. The fragment is removed from the address first, whatever it holds; the portal's
 * credential and user, and every other application's key, are removed from this tab. With a valid code in the fragment:
 * any key an earlier opening kept for this application dropped, so a refused trade never leaves the page on an older
 * one; the code traded, the key kept and returned. Without one, which is a reload, or a fragment holding no valid `o`
 * (a code that is malformed, or a `c` alone, which is ignored): nothing is traded and the tab's own key for this
 * application is returned, even when the fragment was malformed and an older key is stored; undefined when it has none.
 * A refused code, or any failure of the trade, is a PortalFailure (a 401 says to open the application again), and its
 * line holds neither the code nor the key.
 */
export async function takeAppSession(win: Window, slug: string): Promise<AppSession | undefined> {
  const hash = win.location.hash;
  const params = new URLSearchParams(hash.length > 1 ? hash.slice(1) : '');
  // Removed whatever it holds, before anything can fail: a code never stays in the address bar or the history entry.
  if (hash.length > 1) win.history.replaceState(null, '', `${win.location.pathname}${win.location.search}`);
  forgetSession(win);
  forgetOtherApps(win, slug);
  const code = params.get('o');
  if (code === null || !SECRET.test(code)) return stored(win, slug);
  win.sessionStorage.removeItem(storageKey(slug));
  const client = new DaemonClient({
    credential: code,
    leaving: new PageLeaving({ win, holdMs: LEAVING_HOLD_MS }),
    unauthorizedLine: reopenLine(slug),
  });
  const traded = await client.json<AppKeyResponse>('POST', Routes.appsKey);
  const session = sessionOf(traded.body, slug);
  if (session === undefined)
    throw new PortalFailure(
      'report',
      `✗ bad_status: ${Routes.appsKey} did not answer a key for ${slug}\n`,
      'bad_status',
      detailOf({ path: Routes.appsKey, status: traded.status }),
    );
  win.sessionStorage.setItem(storageKey(slug), JSON.stringify(session));
  return session;
}

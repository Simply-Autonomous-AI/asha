// The one place that says which daemon user a website session is (docs/plans/chat.md, Part 2). The
// relay's calls, the keys of a session, the hand-over to a page and every test of them take the user from here, so a
// person is one user over every path and a shared person's messages never land in the owner's chats (PRINCIPLES §9).
// It is named for the session and not `personOf`, which already names the reverse in channel-content.ts: from a user
// to the person it belongs to.

import { sharedUserOf, type Role } from './channel-content.js';

/** A session as the user is made from it: its role and its account's `cal`, as the relay's ring gives them. */
export interface SessionWho {
  readonly role: Role;
  readonly cal: string;
}

/** What the answer depends on besides the session. */
export interface SessionUserRules {
  /** This Mac's account as a user id: the owner's user for an application with an API. */
  readonly loginUser: string;
  /** The website user stored by `asha --cloud channels`, or undefined while none is. */
  readonly stored: string | undefined;
  /** Whether the application or channel the session acts on is an application with an API. */
  readonly api: boolean;
}

/**
 * The daemon user of a session. For an application with an API the owner is this Mac's account and a shared person is
 * `sharedUserOf` their account, whatever user is stored. For any other channel the owner is the stored user, and a
 * shared person is `sharedUserOf` their account once a user is stored, and undefined until then, as it has always been:
 * a channel with no stored user acts for nobody.
 */
export function userOfSession(who: SessionWho, rules: SessionUserRules): string | undefined {
  if (who.role === 'owner') return rules.api ? rules.loginUser : rules.stored;
  return rules.api || rules.stored !== undefined ? sharedUserOf(who.cal) : undefined;
}

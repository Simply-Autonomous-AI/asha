// What the portal's Applications view says about an application and does to open one (docs/plans/chat.md R36, step 17),
// as plain functions over plain values, with no page in them: the address its page is opened at, how old an opening
// code may be before another is asked for, why an application that is not ready cannot be opened, whether its team
// runs, and how many of the runs are asked for at a time. The view (apps-view.ts) draws them. Nothing here names an
// application: each is the daemon's own listing.

import type { AppRunState, AppState } from '../shared/protocol.js';

/**
 * How long an opening code works at the daemon (docs/plans/chat.md R3): 60 seconds, once. This page cannot import the
 * daemon's own constant (src/daemon/apps/keys.ts, a Node module), so tests/unit/portal-applications.test.ts holds the
 * two equal.
 */
export const CODE_LIFE_MS = 60_000;

/**
 * What a new tab needs of a code's life to load, and to trade it for its key: a code with less than this left is
 * treated as spent, and another is asked for.
 */
const TRADE_MARGIN_MS = 10_000;

/** How old a code may be, by this page's own clock, and still be offered: what is left of its life but the margin. */
export const CODE_FRESH_MS = CODE_LIFE_MS - TRADE_MARGIN_MS;

/**
 * Whether a code asked for at `askedAt` may still be offered at `now`, both read from the wall clock in milliseconds. The
 * wall clock, not a timer, since a Mac that slept lets the daemon's 60 s run out while a timer stood still. The time is
 * counted from when the request was sent, never from its answer, so a slow answer makes a code look older and never
 * younger; a clock that went back is not trusted.
 */
export function codeIsFresh(askedAt: number, now: number): boolean {
  const age = now - askedAt;
  return age >= 0 && age < CODE_FRESH_MS;
}

/** The most characters of an application's slug: the daemon's own bound (docs/plans/archive/applications.md R54). */
const SLUG_MAX = 28;

/** The letters a slug begins with, and the characters it goes on with. */
const SLUG_FIRST = 'abcdefghijklmnopqrstuvwxyz';
const SLUG_REST = `${SLUG_FIRST}0123456789-`;

/**
 * Whether `slug` is one the daemon could serve: lower-case letters, digits and dashes, beginning with a letter, at
 * most SLUG_MAX characters ("notes" and "image-1" are; "Notes", "a/b", ".." and "" are not). Not a regular expression:
 * a page's source holds no remote address (tests/unit/portal-guards.test.ts), where a pattern's tester link would be one.
 */
export function isSlug(slug: string): boolean {
  const [first = ''] = slug;
  return (
    first !== '' &&
    SLUG_FIRST.includes(first) &&
    slug.length <= SLUG_MAX &&
    Array.from(slug).every((c) => SLUG_REST.includes(c))
  );
}

/**
 * The address of an application's page, `<origin>/apps/<slug>/`, with the opening code in its fragment as `o` and
 * nothing else: not a query, which the daemon would see and log, and no key of this page's. The page that opens there
 * takes the code out of its address first, whatever else is in it, and trades it (src/app-shell/app-session.ts). A slug
 * the daemon could not have served is a defect and throws, so no address ever leaves `/apps/<slug>/`.
 */
export function appAddress(origin: string, slug: string, code: string): string {
  if (!isSlug(slug)) throw new Error(`no application has the slug ${JSON.stringify(slug)}`);
  const address = new URL(`/apps/${slug}/`, origin);
  address.hash = new URLSearchParams({ o: code }).toString();
  return address.href;
}

/** The words around the team's name in the state of an application whose team is not installed. */
const TEAM_BEFORE = 'team ';
const TEAM_AFTER = ' not installed';

/**
 * Why an application that is not ready cannot be opened, as the end of a sentence: its files are not as it was built
 * with, or its team is not installed. Any other state is one this page has no words for, which the daemon that serves
 * the page cannot have listed: a defect, thrown and so shown, never worded as if it were understood.
 */
export function notReadyLine(state: Exclude<AppState, 'ready'>): string {
  if (state === 'files changed') return 'its files have changed since it was built, so asha does not serve it';
  const named = state.startsWith(TEAM_BEFORE) && state.endsWith(TEAM_AFTER);
  const team = state.slice(TEAM_BEFORE.length, state.length - TEAM_AFTER.length);
  if (!named || team === '')
    throw new Error(`the daemon listed an application in a state this page has no words for: ${state}`);
  return `its team, ${team}, is not installed`;
}

/** Whether an application's team runs: every member online, some of them, or none. */
export type TeamState = 'running' | 'partly running' | 'not running';

/** The state of the team of `run`: running when every member of its roster is online, partly when only some are. */
export function teamState(run: AppRunState): TeamState {
  if (run.up) return 'running';
  return run.agents.length > 0 ? 'partly running' : 'not running';
}

/**
 * How many applications' runs are asked for at a time. Each answer holds up to fifty messages of the run's history
 * (read with the main key, so everyone's), which the list reads and discards: asked all at once, twenty applications
 * would be twenty of them in the daemon at the same moment.
 */
export const READ_AT_ONCE = 4;

/**
 * Reads each of `items` with `read`, at most `size` at a time and in the order of the list: the answers come back in
 * that order. The first failure ends it: no later one is asked for, so a daemon that refuses the key or is stopping is
 * asked once more, not once for every application. `stop`, when given, is tested before each batch: once it says so, no
 * later batch is asked for and the answers so far are given, for a reading that something newer has taken the place of.
 */
export async function inBatches<Item, Answer>(
  items: readonly Item[],
  size: number,
  read: (item: Item) => Promise<Answer>,
  stop?: () => boolean,
): Promise<Answer[]> {
  const batches = Array.from({ length: Math.ceil(items.length / size) }, (_, at) =>
    items.slice(at * size, (at + 1) * size),
  );
  return batches.reduce<Promise<Answer[]>>(async (done, batch) => {
    const answers = await done;
    return stop?.() === true ? answers : [...answers, ...(await Promise.all(batch.map(read)))];
  }, Promise.resolve([]));
}

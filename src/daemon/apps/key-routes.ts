// Who a request's caller is, and what an application key reaches (docs/plans/chat.md, design 5.5, R1, R2; step 3). The
// daemon's one check, guard() in server.ts, answers who each request comes from before any route reads it: the page's
// own files need nobody; `/v1/` takes the main key, the relay's own credential, an application key, or, on
// `POST /v1/apps/key` alone, an opening code; `/agent/` takes an agent's token. This file holds what follows from the
// answer: the routes an application key may use, closed by default, so a route this table does not name is 403 to it
// however it came to exist; the checks a handler makes of what a request names, which an application key fills in from
// itself and is refused for naming another's; and the licence agreements each key was shown, the only ones it may
// agree to. A key of a signed-in website session (session-keys.ts; docs/plans/chat.md, Part 2) is an application key
// that carries its session, and reaches a table of its own, the same but for the files; its licence agreement is the
// owner's alone (docs/plans/chat.md, "First run on the website").

import { canonicalJson } from '../../shared/jcs.js';
import { Routes, type AgreementLists, type AgreementOffer } from '../../shared/protocol.js';
import { isSharedUser } from '../../shared/shared-user.js';
import type { AppKey, AppKeys } from './keys.js';
import { appChannel } from './run.js';

/** Who a request comes from, as guard() found it. */
export type Caller =
  /** A path of no API family: the portal's and the applications' files, which hold no person's data. */
  | { readonly kind: 'static' }
  /** The main key, from `daemon.json`: the command line and the portal. */
  | { readonly kind: 'control' }
  /** The relay's own credential, made at each start and held in memory: the main key's routes (R4). */
  | { readonly kind: 'relay' }
  | { readonly kind: 'agent'; readonly token: string }
  /** An opening code, traded by the guard on `POST /v1/apps/key`, the one route it reaches. */
  | { readonly kind: 'opening'; readonly traded: { readonly secret: string; readonly key: AppKey } }
  | { readonly kind: 'app'; readonly key: AppKey };

/**
 * How a route of {@link APP_KEY_ROUTES} is held to the key: the key's own application, its own channel (and user), a
 * licence offered to it, its channel's files while its application has no API, or anything the route answers.
 */
export type AppKeyScope = 'own-app' | 'own-channel' | 'offered-licence' | 'files' | 'any';

/** A returned file's own routes, as the dispatch names that prefix route: its id one placeholder. */
export const RETURNED_FILE_ROUTE = `${Routes.channelFiles}/<id>`;

/** An application's API routes (docs/plans/chat.md R8), as the dispatch names that prefix route: any path under `api/`. */
export const APP_API_ROUTE = `${Routes.apps}/<slug>/api/*`;

/**
 * The routes an application key may use (docs/plans/chat.md, "Routes an application key may use"), keyed as the
 * daemon's dispatch is, `<method> <path>`; a route absent from it is 403 `forbidden` to an application key.
 */
export const APP_KEY_ROUTES: Readonly<Record<string, AppKeyScope>> = {
  [`GET ${Routes.health}`]: 'any',
  [`GET ${Routes.apps}`]: 'own-app',
  [`GET ${Routes.appsRun}`]: 'own-app',
  [`POST ${Routes.appsRun}`]: 'own-app',
  [`POST ${Routes.licences}`]: 'offered-licence',
  [`GET ${Routes.modulesSetup}`]: 'own-app',
  [`POST ${Routes.modulesSetup}`]: 'own-app',
  [`POST ${Routes.modulesTest}`]: 'own-app',
  [`GET ${Routes.channel}`]: 'own-channel',
  [`POST ${Routes.channelStop}`]: 'own-channel',
  [`POST ${Routes.conversations}`]: 'own-channel',
  [`POST ${Routes.channelSpace}`]: 'files',
  [`POST ${Routes.channelFiles}`]: 'files',
  [`GET ${RETURNED_FILE_ROUTE}`]: 'files',
  [`POST ${Routes.portalErrors}`]: 'any',
  [`GET ${APP_API_ROUTE}`]: 'own-app',
  [`POST ${APP_API_ROUTE}`]: 'own-app',
  [`PATCH ${APP_API_ROUTE}`]: 'own-app',
  [`DELETE ${APP_API_ROUTE}`]: 'own-app',
};

/**
 * The scopes a session key's routes are held to: the local table's, without the files, which a website session never
 * reaches.
 */
export type SessionKeyScope = Exclude<AppKeyScope, 'files'>;

/**
 * The routes a key of a signed-in website session may use (docs/plans/chat.md, "Routes an application key may use",
 * the direct column), keyed as {@link APP_KEY_ROUTES} is, and every one of them its row too: a route absent
 * from it is 403 `forbidden`, closed by default. Left out on purpose: `POST /v1/channel/space`, `POST /v1/channel/files`
 * and `GET /v1/channel/files/<id>`. `POST /v1/licences` is in it since 0.2.14 (docs/plans/chat.md, "First run on the
 * website"), held as a local key's is to what that key's own start showed it, and the owner's alone: its handler refuses
 * a shared person's key ({@link ownerOnlyAgreement}). The relay's own hand-over route and the direct guard's proof and
 * trade are no key's: they are answered or credentialed before any table is read.
 */
export const SESSION_KEY_ROUTES: Readonly<Record<string, SessionKeyScope>> = {
  [`GET ${Routes.health}`]: 'any',
  [`GET ${Routes.apps}`]: 'own-app',
  [`GET ${Routes.appsRun}`]: 'own-app',
  [`POST ${Routes.appsRun}`]: 'own-app',
  [`POST ${Routes.licences}`]: 'offered-licence',
  [`GET ${Routes.modulesSetup}`]: 'own-app',
  [`POST ${Routes.modulesSetup}`]: 'own-app',
  [`POST ${Routes.modulesTest}`]: 'own-app',
  [`GET ${Routes.channel}`]: 'own-channel',
  [`POST ${Routes.channelStop}`]: 'own-channel',
  [`POST ${Routes.conversations}`]: 'own-channel',
  [`POST ${Routes.portalErrors}`]: 'any',
  [`GET ${APP_API_ROUTE}`]: 'own-app',
  [`POST ${APP_API_ROUTE}`]: 'own-app',
  [`PATCH ${APP_API_ROUTE}`]: 'own-app',
  [`DELETE ${APP_API_ROUTE}`]: 'own-app',
};

/** The table an application key is held to: its session's when it has one, else the local key's. */
function tableOf(key: AppKey): Readonly<Record<string, AppKeyScope>> {
  return key.session === undefined ? APP_KEY_ROUTES : SESSION_KEY_ROUTES;
}

/**
 * The routes each capability of the host's list (`GET /v1/apps`) is used through: a key is let use a capability when its
 * table holds every one of its routes. A capability not named here is no key's, so a capability added to the list
 * reaches no key until someone decides it here.
 */
const CAPABILITY_ROUTES: Readonly<Record<string, readonly string[]>> = {
  'api.call': [`GET ${APP_API_ROUTE}`],
  'channels.say': [`POST ${Routes.conversations}`],
  'channels.watch': [`GET ${Routes.channel}`],
  'files.attach': [`POST ${Routes.channelSpace}`, `POST ${Routes.channelFiles}`],
  'files.view': [`GET ${RETURNED_FILE_ROUTE}`],
  'licences.agree': [`POST ${Routes.licences}`],
  'modules.setup': [`GET ${Routes.modulesSetup}`, `POST ${Routes.modulesSetup}`, `POST ${Routes.modulesTest}`],
  'run.launch': [`POST ${Routes.appsRun}`],
};

/**
 * The capabilities of `capabilities` that `key` is let use. For a key of an application with an API (`withApi`): those
 * whose routes its table holds, and not the files ones whatever the table says, which the daemon refuses every key of
 * an application with an API (`ownFiles`). So a local key keeps `licences.agree` (it agrees to what its own start showed
 * it) and loses `files.attach` and `files.view`; a session key loses those, and keeps `licences.agree` only when it is
 * the owner's ({@link mayAgree}). For a key of an application with no API, the list as it is but for `api.call`, whose
 * calls it would be answered 404 `no_api` (the review of the Part 1 fix wave, Minor 3). In the order given.
 */
export function capabilitiesOfKey(key: AppKey, capabilities: readonly string[], withApi: boolean): readonly string[] {
  if (!withApi) return capabilities.filter((capability) => capability !== 'api.call');
  const table = tableOf(key);
  return capabilities.filter((capability) => {
    const routes = Object.hasOwn(CAPABILITY_ROUTES, capability) ? CAPABILITY_ROUTES[capability] : undefined;
    if (capability === 'licences.agree' && !mayAgree(key)) return false;
    return routes !== undefined && routes.every((route) => Object.hasOwn(table, route) && table[route] !== 'files');
  });
}

/**
 * Whether `key` may agree to a licence at all (docs/plans/chat.md, "First run on the website"): the server's owner's key,
 * never a shared person's ({@link isSharedUser}, the daemon's one rule for telling one from the owner, as R255's).
 * The licence agreement is the home's, one for every person of the server, so only its owner says yes to it.
 */
export function mayAgree(key: AppKey): boolean {
  return !isSharedUser(key.user);
}

/**
 * The licence route's owner check: an application key of a shared person is {@link Forbidden}, whatever its page shows
 * and whatever it was shown. Any other caller (the main key, the relay's, the owner's keys) goes on to the offer check.
 */
export function ownerOnlyAgreement(caller: Caller): void {
  const key = appKeyOf(caller);
  if (key !== undefined && !mayAgree(key))
    throw new Forbidden('the licences of a server are agreed to by its owner, never by a person it is shared with');
}

/**
 * The setup routes' owner check (docs/plans/chat.md, "Capabilities"): storing a module's key or limits, or spending a
 * credit on a test, is the server's owner's alone. An application key of a shared person is {@link Forbidden}, before
 * its body is read; any other caller (the main key, the owner's keys) goes on.
 */
export function ownerOnlySetup(caller: Caller): void {
  const key = appKeyOf(caller);
  if (key !== undefined && isSharedUser(key.user))
    throw new Forbidden("a server's modules are set up by its owner, never by a person it is shared with");
}

/** Whether `caller` is told an optional module's setup in full (the owner), or only whether it is on (a shared person). */
export function toldSetup(caller: Caller): boolean {
  const key = appKeyOf(caller);
  return key === undefined || !isSharedUser(key.user);
}

/** The code's own route: an opening code reaches it and nothing else, and the main key and the relay's do not. */
const KEY_ROUTE = `POST ${Routes.appsKey}`;

/**
 * Which routes each other kind of caller may use at all. guard() gives `static` and `agent` only on their own
 * families, the files and `/agent/`, whose routes they all reach. An application key is held to its own table.
 */
const ADMITTED: Readonly<Record<Exclude<Caller['kind'], 'app'>, (route: string) => boolean>> = {
  opening: (route) => route === KEY_ROUTE,
  control: (route) => route !== KEY_ROUTE,
  relay: (route) => route !== KEY_ROUTE,
  static: () => true,
  agent: () => true,
};

/**
 * Whether `caller` may use the route `route` names at all: an application key only a route of its table (a session
 * key's, when it carries a session), an opening code only its own route. What a request names within the route is the
 * handler's to check ({@link ownApp}, {@link ownChannel}, {@link ownUser}).
 */
export function admits(caller: Caller, route: string): boolean {
  if (caller.kind === 'app') return Object.hasOwn(tableOf(caller.key), route);
  return ADMITTED[caller.kind](route);
}

/**
 * A request names an application, channel or user that is not its key's: answered 403 `forbidden` by the server. Its
 * answer is the same for every such refusal, so it tells a key nothing of what exists; `shown` is for a caller that
 * holds the main key or an agent's token, whom the refusal's own words (`detail`) are safe to tell and useful to (chat
 * step 4: the command line's `user=` for an application with an API; an agent told why its erase was refused). No other
 * caller is told them (server.ts refuseForbidden names the two).
 */
export class Forbidden extends Error {
  constructor(
    detail: string,
    readonly shown = false,
  ) {
    super(detail);
    this.name = 'Forbidden';
  }
}

/** The application key `caller` presents, or undefined for any other caller. */
export function appKeyOf(caller: Caller): AppKey | undefined {
  return caller.kind === 'app' ? caller.key : undefined;
}

/** An application key names only its own application: another slug, or none, is {@link Forbidden}. */
export function ownApp(caller: Caller, slug: string): void {
  const key = appKeyOf(caller);
  if (key !== undefined && slug !== key.slug) throw new Forbidden('an application key names its own application');
}

/** An application key names only its own application's channel, `app-<slug>`. */
export function ownChannel(caller: Caller, channel: string): void {
  const key = appKeyOf(caller);
  if (key !== undefined && channel !== appChannel(key.slug))
    throw new Forbidden("an application key names its own application's channel");
}

/**
 * R255: the stop of an application's team, which ends every person's work on it, is the owner's alone: an application
 * key of a shared person ({@link isSharedUser}, the daemon's one rule for telling one from the owner) is
 * {@link Forbidden}, whatever its page shows. A shared person stops only their own reply, through the application's API.
 */
export function ownerOnly(caller: Caller): void {
  const key = appKeyOf(caller);
  if (key !== undefined && isSharedUser(key.user))
    throw new Forbidden("a shared person's key stops only their own reply, never the team");
}

/**
 * The user a request acts as: for an application key, its own, whether the request names it or leaves it out, and
 * another named is {@link Forbidden}; for any other caller, the one the request names (R12: the main key and the relay
 * as they were).
 */
export function ownUser(caller: Caller, named: string | undefined): string | undefined {
  const key = appKeyOf(caller);
  if (key === undefined) return named;
  if (named !== undefined && named !== key.user) throw new Forbidden('an application key names its own user');
  return key.user;
}

/** An agreement's items, each as one text: a model with its licence, source and fingerprint; a notice with its text. */
function itemsOf(lists: AgreementLists): string[] {
  return [
    ...lists.licences.flatMap((licence) =>
      licence.models.map((model) =>
        canonicalJson({ licence: licence.id, id: model.id, source: model.source, fingerprint: model.fingerprint }),
      ),
    ),
    ...lists.notices.map((notice) =>
      canonicalJson({ pack: notice.pack, text: notice.text, fingerprint: notice.fingerprint }),
    ),
  ];
}

/** What one key was shown: the digests of the agreements, and every item they listed. */
interface Shown {
  readonly digests: Set<string>;
  readonly items: Set<string>;
}

/**
 * The licence agreements each application key was shown (docs/plans/chat.md, the route table; ruling R16): the
 * digests a `licences_not_agreed` refusal gave that key, and the items they listed. A key agrees only to a digest it
 * was shown naming only items it was shown, and a conflict's lists (a 409 `agreement_changed`, built from what the
 * request named) are offered to it only when every item in them was shown to it already, so no request can widen what
 * a key may agree to. They belong to the one key, never to another of the same application or user, and go when it
 * ends.
 */
export class LicenceOffers {
  private readonly byKey = new Map<string, Shown>();

  constructor(private readonly keys: Pick<AppKeys, 'onEnd'>) {}

  /** Records that `key` was shown `agreement`; the first offer to a key listens for its end. */
  offer(key: AppKey, agreement: AgreementOffer): void {
    const shown = this.shownTo(key);
    shown.digests.add(agreement.digest);
    for (const item of itemsOf(agreement)) shown.items.add(item);
  }

  /**
   * Offers `agreement`, a conflict's lists, by its digest alone: it adds no item to what `key` was shown, so it is
   * agreeable only when every item in it was shown already (R16, through {@link offered}); a key shown nothing is
   * offered nothing.
   */
  offerAgain(key: AppKey, agreement: AgreementOffer): void {
    this.byKey.get(key.id)?.digests.add(agreement.digest);
  }

  /** Whether `key`, not ended since, was shown `agreement`'s digest, and every item it names. */
  offered(key: AppKey, agreement: AgreementOffer): boolean {
    const shown = this.byKey.get(key.id);
    return (
      shown !== undefined &&
      shown.digests.has(agreement.digest) &&
      itemsOf(agreement).every((item) => shown.items.has(item))
    );
  }

  /** What `key` was shown, made on its first offer, which listens for its end. */
  private shownTo(key: AppKey): Shown {
    const held = this.byKey.get(key.id);
    if (held !== undefined) return held;
    const shown: Shown = { digests: new Set(), items: new Set() };
    this.byKey.set(key.id, shown);
    // A key that has ended already is told on the next microtask (AppKeys.onEnd): what it was shown goes then.
    this.keys.onEnd(key.id, () => {
      this.byKey.delete(key.id);
    });
    return shown;
  }
}

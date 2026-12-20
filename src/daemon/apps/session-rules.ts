// The daemon's rules for a key of a signed-in website session (chat part 2, T7; design 5.8, 5.8a; R103, R116, R122,
// R135): what the server's check refuses it by the website's access, and what every answer under it says when it is not
// the application's own. Its content (the channel's events, the run, the launch and send streams) is built by
// SessionContent (cloud/session-content.ts); this file holds what that class does not: the refusals' fixed sentences,
// the failures of the API path, the application list and the stop's stream, each built field by field, so a field the
// daemon adds tomorrow is not sent until a line here names it. No sentence here is the daemon's own words of a cause:
// those stay in the server's own log (R135), for the owner's page too.

import type { AppsResponse, AppSummary, ChannelStopEvent } from '../../shared/protocol.js';
import type { Clean } from '../cloud/channel-content.js';
import type { WebAccess } from '../cloud/channel-settings.js';

// The server reads the website's access through this file, and not the settings' own module, which only the files that
// read a stored agreement import (tests/unit/agreement-number-types.test.ts).
export type { WebAccess };
import type { ApiFailure } from './api-calls.js';
import type { Caller } from './key-routes.js';
import type { AppKey, KeySession } from './keys.js';

/** An application key of a website session: the one kind of key these rules are for. */
export interface SessionKey extends AppKey {
  readonly session: KeySession;
}

/** Whether `key` is a website session's. */
export function isSessionKey(key: AppKey): key is SessionKey {
  return key.session !== undefined;
}

/** The session key `caller` presents, or undefined for any other caller, a local application key among them. */
export function sessionKeyOf(caller: Caller): SessionKey | undefined {
  return caller.kind === 'app' && isSessionKey(caller.key) ? caller.key : undefined;
}

/** What every sentence ends with unless it says another thing to do (the form of SessionContent's own sentences). */
const ASK_THE_OWNER = "the owner can find the cause in the server's own log, and anyone else should ask the owner";
const THE_APPLICATION = "whoever made the application can find out why in the server's own log";
const TRY_AGAIN = 'try again in a moment';
const OPEN_AGAIN = 'open the application again';
const ASK_FOR_ACCESS = 'the owner can switch it on with asha --cloud';
const sentence = (what: string, action: string = ASK_THE_OWNER): string => `${what}; ${action}.`;

/**
 * The failures of design 5.11 the daemon itself gives on the API path and on every route a session key reaches, each a
 * fixed sentence: the daemon's words of why (a slug, a schema's path, a body's problem, an id it did not find) are in the
 * log and never in an answer under a session key. A code no row names is an application's own, from its stream's end.
 */
const FAILURE_SENTENCES: Readonly<Record<string, string>> = {
  unauthenticated: sentence('The key is not valid or has ended', OPEN_AGAIN),
  forbidden: sentence('This key may not do that', THE_APPLICATION),
  unknown_app: sentence('No such application is on this server', THE_APPLICATION),
  not_running: sentence("The application's team is not running", 'start it and try again'),
  no_api: sentence('The application serves no API', THE_APPLICATION),
  unknown_operation: sentence("No operation of the application's API answers this request", THE_APPLICATION),
  bad_request: sentence("The request does not match the application's API", THE_APPLICATION),
  too_large: sentence('The request or its answer is larger than the server takes', THE_APPLICATION),
  busy: sentence('Too many calls are in progress', TRY_AGAIN),
  timeout: sentence('The application did not answer in time', TRY_AGAIN),
  // R128: that the agent left before its answer came, never that nothing was changed.
  agent_left: sentence("The application's agent left before its answer came", 'read the state again before repeating'),
  api_failed: sentence("The application's answer could not be passed on", THE_APPLICATION),
  switch_off: sentence("The website's access to this server is off", ASK_FOR_ACCESS),
  input_off: sentence(
    "This server's channels are watch only, so nothing can be changed from the website",
    ASK_FOR_ACCESS,
  ),
};

/** The most bytes of an application's own failure message a session key is given (R122): its words, cleaned and cut. */
const FAILURE_MESSAGE_BYTES = 200;

/** The most bytes of an application's own failure code a session key is given: a code is a word, never a text. */
const FAILURE_CODE_BYTES = 64;

/** The 5.11 failure of `code` as a session key is told it: its fixed sentence, not retryable, nothing else. */
function failureOf(code: 'switch_off' | 'input_off'): ApiFailure {
  return { code, message: FAILURE_SENTENCES[code] ?? '', retryable: false };
}

/** What a session key is refused while the website's access is off (design 5.11). */
const SWITCH_OFF: ApiFailure = failureOf('switch_off');

/** What a session key is refused for a call that changes something while the channels are watch only (design 5.8). */
const INPUT_OFF: ApiFailure = failureOf('input_off');

/**
 * Why a session key's request is refused by the website's access, or undefined when it is not: everything while it is
 * `off`, every request but `GET` while it is `watch`. Anything that is not `on` or `watch` is `off`.
 */
export function accessRefusal(access: WebAccess, method: string): ApiFailure | undefined {
  if (access === 'on') return undefined;
  if (access === 'watch') return method === 'GET' ? undefined : INPUT_OFF;
  return SWITCH_OFF;
}

/**
 * R183, R237: what a call in flight that is not a GET is told when the website's input goes, over the relay or straight
 * to this server: it may have run, since one that reached the application cannot be taken back. Never "not sent".
 */
export const INPUT_OFF_IN_FLIGHT: ApiFailure = {
  code: 'input_off',
  message: "The website's input was turned off while the call ran: what it asked may already have been done.",
  retryable: false,
};

/** R195, R237: the same at the website's switch off (the channels', the applications' or an unbinding's). */
export const SWITCH_OFF_IN_FLIGHT: ApiFailure = {
  code: 'switch_off',
  message:
    "The website's switch was turned off, so the call was ended: if it had reached the application, what it asked may already have been done.",
  retryable: false,
};

/** The two cuts' own words, which a session key is told as they are, not in the code's fixed sentence. */
const IN_FLIGHT_WORDS: Readonly<Record<string, string>> = {
  [INPUT_OFF_IN_FLIGHT.code]: INPUT_OFF_IN_FLIGHT.message,
  [SWITCH_OFF_IN_FLIGHT.code]: SWITCH_OFF_IN_FLIGHT.message,
};

/** What the daemon ends when the website's access changes: its keys, and the prompts a website session holds. */
export interface AccessEnds {
  /**
   * Ends every call in flight under a website session's key that is not a GET, the page's and the relay's, with
   * `failure` (`SessionWrites.cutAll`; T11's fix round, R237).
   */
  readonly writes: (failure: ApiFailure) => void;
  /** Ends every session key and code (`SessionKeys.endAll`). */
  readonly endAll: () => void;
  /** Takes back every prompt a website session holds for a team's start (`HeldPrompts.inputOff`). */
  readonly inputOff: () => void;
}

/**
 * The daemon's side of a change of the website's access (T9; R183, R195, R237), told by the relay at the tick that reads
 * it: at `off` every write in flight under a session key is cut, told it may have run, then every session key ends and
 * the website's held prompts are taken back; at `watch` the writes are cut and the prompts taken back, the keys reading
 * on; at `on` nothing ends. The relay cuts its own calls in flight too (`ApiRelay.cutWrites`, the lane's cut).
 */
export function webAccessChanged(next: WebAccess, to: AccessEnds): void {
  if (next === 'watch') to.writes(INPUT_OFF_IN_FLIGHT);
  if (next === 'off') to.writes(SWITCH_OFF_IN_FLIGHT);
  if (next === 'off') to.endAll();
  if (next !== 'on') to.inputOff();
}

/**
 * Whether a website session's prompt may be held for a team's start now (T9's fix round; R183, R237): only while the
 * website's access is `on`. Under `watch` and `off` one let in before the switch and reaching the held prompts after it
 * is taken back at once, never held (`HeldPrompts`' `webInput`).
 */
export function webInputOn(access: WebAccess): boolean {
  return access === 'on';
}

/** Larger than any text: `clean`'s own cut, which ends in a marker past its bound, never comes into play. */
const UNCUT = Number.MAX_SAFE_INTEGER;

/**
 * `text` cut to at most `bytes` bytes of UTF-8 at a character's edge, with nothing added (security review 1, issue 6:
 * a marker after the cut would go past the bound, and tell the length of the words cut).
 */
function cutTo(text: string, bytes: number): string {
  let used = 0;
  let out = '';
  for (const character of text) {
    used += Buffer.byteLength(character);
    if (used > bytes) break;
    out += character;
  }
  return out;
}

/**
 * A failure of design 5.11 as a session key is told it: a code the daemon gives keeps its code, its `retryable` and its
 * `retryAfterMs`, with the code's fixed sentence for its message; any other code is an application's own, and its code
 * and words are cleaned of the server's secrets and cut with no marker, the message to {@link FAILURE_MESSAGE_BYTES} bytes.
 */
export function sessionFailure(failure: ApiFailure, clean: Clean): ApiFailure {
  // A write cut in flight keeps its own words, which say it may have run (R237); the daemon alone gives these codes.
  if (Object.hasOwn(IN_FLIGHT_WORDS, failure.code) && IN_FLIGHT_WORDS[failure.code] === failure.message)
    return { code: failure.code, message: failure.message, retryable: failure.retryable };
  const fixed = Object.hasOwn(FAILURE_SENTENCES, failure.code) ? FAILURE_SENTENCES[failure.code] : undefined;
  return {
    code: fixed === undefined ? cutTo(clean(failure.code, UNCUT), FAILURE_CODE_BYTES) : failure.code,
    message: fixed ?? cutTo(clean(failure.message, UNCUT), FAILURE_MESSAGE_BYTES),
    retryable: failure.retryable,
    ...(typeof failure.retryAfterMs === 'number' ? { retryAfterMs: failure.retryAfterMs } : {}),
  };
}

/**
 * The refusals of the routes a session key reaches that are no 5.11 failure, by their `reason`: the application's state
 * (R59, R60), its channel's, a send's (R17, R82). A reason no row names is answered by its status alone and not named.
 */
const REFUSAL_SENTENCES: Readonly<Record<string, string>> = {
  unknown_app: sentence('No such application is on this server', THE_APPLICATION),
  'files changed': sentence("The application's files are not as it was installed", ASK_THE_OWNER),
  api_member_missing: sentence("The application's team does not serve its API as the application names it"),
  unknown_channel: sentence("No agent is on the application's channel", 'start it first'),
  upload_gone: sentence('The file named with the message is no longer kept by the server', 'attach it again'),
  key_reused: sentence('This key was used before for another message', 'send it under a new key'),
  stopping: sentence('The server is stopping', TRY_AGAIN),
  // `POST /v1/licences`'s two 409s, to the owner's website page (docs/plans/chat.md, "First run on the website").
  agreement_changed: sentence(
    'The licences changed while they were being read, or were agreed to meanwhile',
    'start the application again, and agree to what it shows if it asks again',
  ),
  agreement_invalid: sentence(
    "The server's file of licence agreements, licence-agreement.json in asha's home, cannot be read",
    'at the server, move that file aside (or restore it from a backup), then start again and agree once more',
  ),
};

/**
 * An application whose team is not installed (`AppState`): one sentence whatever the team, its name kept as the reason.
 * Matches "team chat_team not installed"; rejects "team Chat not installed", "team chat_team not installed; see /Users"
 * (https://regex101.com/?regex=%5Eteam%20%5Ba-z%5D%5Ba-z0-9_-%5D%7B0%2C63%7D%20not%20installed%24&testString=team%20chat_team%20not%20installed%0Ateam%20Chat%20not%20installed).
 */
const TEAM_NOT_INSTALLED = /^team [a-z][a-z0-9_-]{0,63} not installed$/;
const NOT_INSTALLED_SENTENCE = sentence("The application's team is not installed on this server");

const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const CONFLICT = 409;
const TOO_LARGE = 413;

/** A refusal whose reason no row names, by its status. */
const STATUS_SENTENCES: Readonly<Record<number, string>> = {
  [BAD_REQUEST]: sentence('The request was not understood', THE_APPLICATION),
  [NOT_FOUND]: sentence('What the request names is not on this server', THE_APPLICATION),
  [CONFLICT]: sentence('The request does not fit the application as it is now', TRY_AGAIN),
  [TOO_LARGE]: sentence('The request is larger than the server takes', THE_APPLICATION),
};
const REFUSED_SENTENCE = sentence('The request was refused');

/** A refusal's body as a session key is given it, `{error, reason?}`: a fixed sentence by its reason, else by its status. */
export function sessionRefusal(status: number, body: unknown): { readonly error: string; readonly reason?: string } {
  const given = typeof body === 'object' && body !== null ? (body as { readonly reason?: unknown }).reason : undefined;
  const reason = typeof given === 'string' ? given : undefined;
  if (reason !== undefined && Object.hasOwn(REFUSAL_SENTENCES, reason))
    return { error: REFUSAL_SENTENCES[reason] ?? REFUSED_SENTENCE, reason };
  if (reason !== undefined && TEAM_NOT_INSTALLED.test(reason)) return { error: NOT_INSTALLED_SENTENCE, reason };
  return {
    error: (Object.hasOwn(STATUS_SENTENCES, status) ? STATUS_SENTENCES[status] : undefined) ?? REFUSED_SENTENCE,
  };
}

/** One application of the list, field by field. */
function summaryOf(app: AppSummary): AppSummary {
  return {
    slug: app.slug,
    title: app.title,
    summary: app.summary,
    version: app.version,
    bundle: app.bundle,
    contract: { major: app.contract.major, minMinor: app.contract.minMinor },
    teams: [...app.teams],
    ...(app.api === undefined ? {} : { api: { member: app.api.member, major: app.api.major } }),
    state: app.state,
  };
}

/** `GET /v1/apps` as a session key is given it: the key's own application alone, every field copied by name. */
export function sessionApps(listing: AppsResponse, slug: string): AppsResponse {
  return {
    contract: { major: listing.contract.major, minor: listing.contract.minor },
    capabilities: [...listing.capabilities],
    version: listing.version,
    build: listing.build,
    apps: listing.apps.filter((app) => app.slug === slug).map(summaryOf),
  };
}

/** The stop's failure, one sentence for both of its causes: its agents', and the idle model servers' after them. */
const STOP_FAILED_SENTENCE = sentence('Stopping the channel did not finish');

/** What one kind of the stop's events is written as: every kind is here, or the build fails. */
type StopWriters = {
  readonly [K in ChannelStopEvent['type']]: (
    event: Extract<ChannelStopEvent, { readonly type: K }>,
  ) => ChannelStopEvent;
};

const STOP_WRITERS: StopWriters = {
  stopping: (event) => ({ type: 'stopping', channel: event.channel, handles: [...event.handles] }),
  agent_stopped: (event) => ({ type: 'agent_stopped', handle: event.handle }),
  model_server_stopped: (event) => ({ type: 'model_server_stopped', model: event.model }),
  stopped: (event) => ({
    type: 'stopped',
    channel: event.channel,
    handles: [...event.handles],
    modelServers: [...event.modelServers],
  }),
  error: () => ({ type: 'error', reason: 'channel_stop_failed', detail: STOP_FAILED_SENTENCE }),
};

/**
 * Every sentence the daemon itself tells a session key of a refusal or a failure: the one list an answer under a
 * session key is held to (tests/unit/daemon-session-key.test.ts), and the list the report of T7 gives.
 */
export const SESSION_SENTENCES: readonly string[] = [
  ...new Set([
    ...Object.values(FAILURE_SENTENCES),
    ...Object.values(REFUSAL_SENTENCES),
    NOT_INSTALLED_SENTENCE,
    ...Object.values(STATUS_SENTENCES),
    REFUSED_SENTENCE,
    STOP_FAILED_SENTENCE,
  ]),
];

/**
 * An event of `POST /v1/channel/stop`'s stream as a session key is given it, field by field, its failure as one fixed
 * sentence (R135); undefined for an event of a kind no writer names.
 */
export function sessionStop(event: ChannelStopEvent): ChannelStopEvent | undefined {
  if (!Object.hasOwn(STOP_WRITERS, event.type)) return undefined;
  // The table is typed kind by kind; looked up by the event's own kind it is the writer for exactly that event.
  return (STOP_WRITERS[event.type] as (each: ChannelStopEvent) => ChannelStopEvent)(event);
}

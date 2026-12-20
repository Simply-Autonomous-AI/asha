// The host's four states (Cloud Connect 2, the web plan's "The host's states", R15, R21, R22): one pure function from
// (state, event) to (state, actions), with no I/O. The relay does the actions; the check-in reports the state as
// `listening` or `off`.
//
// | State       | The host is                                   | Reports   | Leaves when                                   |
// | unbound     | making no cloud request                       | nothing   | bound → standing by                           |
// | off         | checking in only; no doorbell                 | off       | live on → standing by; refused → unbound      |
// | standing by | holding the doorbell and nothing else         | listening | a valid ring → in session; live off → off;    |
// |             |                                               |           | refused → unbound                             |
// | in session  | holding sessions on the doorbell's connection | listening | the last session closes, or an end that       |
// |             |                                               |           | closes them all → standing by; live off → off;|
// |             |                                               |           | refused → unbound                             |
//
// A lost connection, a 404 from a stage whose relay is off and a `capped` answer change no state (the relay retries,
// and the check-in says `off` while it holds no doorbell); an event a state does not name changes nothing.

export const HOST_STATES = ['unbound', 'off', 'standing_by', 'in_session'] as const;
export type HostState = (typeof HOST_STATES)[number];

export const HOST_EVENTS = [
  /** `asha --login` succeeded. */
  'bound',
  'live_on',
  'live_off',
  /** The host token or a renewal was refused as unbound or expired. */
  'token_refused',
  /** A `ring` that passed R38 and R16, on the doorbell subscription. */
  'ring',
  /** The last open session closed. */
  'sessions_closed',
  /** An `end` that closed every session. */
  'end_all',
] as const;
export type HostEvent = (typeof HOST_EVENTS)[number];

type HostAction =
  | 'open_doorbell'
  | 'close_doorbell'
  | 'open_session'
  | 'close_sessions'
  /** A check-in at once, so the website is not an hour behind (the host's states). */
  | 'checkin';

export interface Transition {
  readonly state: HostState;
  readonly actions: readonly HostAction[];
}

type Table = Readonly<Record<HostState, Partial<Readonly<Record<HostEvent, Transition>>>>>;

// A refusal checks in once at once: the scheduler's check-in, refused in turn, removes the key, token and binding and logs
// `cloud.unbound` (R24). Without it a relay that learns of the unbind first stops, `asha --cloud live off` (whose
// check-in would find it) is never read, and the binding stays on disk until the hourly check-in (the stage run of
// 2026-12-18, S12). It is the unbinding's last request, the host's own, made with the token just refused.
const REFUSED_IN_SESSION: Transition = { state: 'unbound', actions: ['close_sessions', 'close_doorbell', 'checkin'] };

const TABLE: Table = {
  unbound: { bound: { state: 'standing_by', actions: ['open_doorbell', 'checkin'] } },
  off: {
    live_on: { state: 'standing_by', actions: ['open_doorbell', 'checkin'] },
    token_refused: { state: 'unbound', actions: ['checkin'] },
  },
  standing_by: {
    ring: { state: 'in_session', actions: ['open_session'] },
    live_off: { state: 'off', actions: ['close_doorbell', 'checkin'] },
    token_refused: { state: 'unbound', actions: ['close_doorbell', 'checkin'] },
  },
  in_session: {
    ring: { state: 'in_session', actions: ['open_session'] },
    sessions_closed: { state: 'standing_by', actions: [] },
    end_all: { state: 'standing_by', actions: ['close_sessions'] },
    live_off: { state: 'off', actions: ['close_sessions', 'close_doorbell', 'checkin'] },
    token_refused: REFUSED_IN_SESSION,
  },
};

/** The next state and what to do (R15). An event the state does not name leaves it as it is, with nothing to do. */
export function transition(state: HostState, event: HostEvent): Transition {
  return TABLE[state][event] ?? { state, actions: [] };
}

/** What a check-in reports for a state (R22): undefined for an unbound host, which makes no check-in. */
export function reported(state: HostState): 'listening' | 'off' | undefined {
  if (state === 'unbound') return undefined;
  return state === 'off' ? 'off' : 'listening';
}

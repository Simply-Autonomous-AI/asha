// The relay's three switches (live, telemetry and sharing) and what the daemon last did with them (Cloud Connect 2, the
// web plan's R17, R21, R27, R49): `ASHA_HOME/cloud/relay.json`, written only by the command line (`--login`,
// `--cloud live on|off`, `--cloud telemetry on|off`, `--cloud sharing on|off`), and `cloud/relay-status.json`, written
// only by the daemon, for `--cloud status`. Each is one writer's, written whole by rename (writePrivateFile), 0600 in the
// cloud folder.
//
// The switches are stored with the binding: each names the host id it was set for, so a switch of an earlier binding
// is not this one's. With none for this binding, live is on (D-0020 (a): binding is the opt-in for the doorbell) and
// telemetry is off: a binding made before this project, or while the stage's relay was off, showed nobody the
// telemetry lines (R27), and only `--login`'s agreement or `--cloud telemetry on` turns it on. Cloud Connect 5 adds
// `sharing` (its R13), off until `asha --cloud sharing on`; a file written before it has none, which reads as off.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writePrivateFile } from '../private-file/index.js';
import { isoTime, objectOf, shown } from './fields.js';

/** The relay's switches for one binding. */
export interface RelaySettings {
  readonly hostId: string;
  readonly live: boolean;
  readonly telemetry: boolean;
  /** CC5's R13: other accounts in the grants list may open sessions. Only `asha --cloud sharing on` sets it. */
  readonly sharing: boolean;
}

/** What the daemon's relay last did, for `--cloud status` (R21, R49). */
export interface RelayStatus {
  readonly hostId: string;
  readonly at: string;
  readonly state: 'off' | 'standing_by' | 'in_session';
  readonly sessions: number;
  /** When the doorbell was last subscribed, ISO 8601; absent before the first. */
  readonly subscribedAt?: string;
  /** The stage's relay is off: the mint answered 404 (R40). */
  readonly relayOff?: boolean;
  /** The mint answered `capped` (R49): its scope and the time it asks again. */
  readonly capped?: { readonly scope: 'server' | 'account' | 'caller'; readonly until: string };
  /** CC5's R14: the accounts of the last grants list, by Cognito user name and their daemon user on this machine. */
  readonly shared?: readonly SharedPerson[];
  /** CC6's R41: the requests relayed for remote inference since the daemon started; absent where it runs no inference. */
  readonly relayed?: number;
}

/** One account the host is shared with, as `--cloud status` prints it (CC5's R12, R14). */
export interface SharedPerson {
  readonly userName: string;
  readonly role: 'operator';
  readonly user: string;
}

const DIR_MODE = 0o700;
/** `hostId`, `live` and `telemetry`, and since Cloud Connect 5 `sharing`. */
const SETTINGS_FIELDS = [3, 4];
const JSON_INDENT = 2;
/** `userName`, `role` and `user`. */
const SHARED_FIELDS = 3;
const STATES: readonly RelayStatus['state'][] = ['off', 'standing_by', 'in_session'];
const SCOPES = ['server', 'account', 'caller'] as const;

/** A file's text, or undefined when there is none. */
export async function readIfThere(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** A file that is not its writer's shape: never read as a default. */
export class RelayFileCorrupt extends Error {
  constructor(file: string) {
    super(`${file} is not what asha writes there; remove it and run the command that sets it again`);
    this.name = 'RelayFileCorrupt';
  }
}

function settingsOf(file: string, text: string): RelaySettings {
  const fields = objectOf(text);
  const { hostId, live, telemetry, sharing } = fields ?? {};
  if (
    fields === undefined ||
    !SETTINGS_FIELDS.includes(Object.keys(fields).length) ||
    (Object.keys(fields).length === SETTINGS_FIELDS[1] && typeof sharing !== 'boolean') ||
    shown(hostId) === undefined ||
    typeof hostId !== 'string' ||
    typeof live !== 'boolean' ||
    typeof telemetry !== 'boolean'
  )
    throw new RelayFileCorrupt(file);
  return { hostId, live, telemetry, sharing: sharing === true };
}

function cappedOf(value: unknown): RelayStatus['capped'] | 'bad' | undefined {
  if (value === undefined) return undefined;
  const fields = typeof value === 'object' && value !== null ? (value as Readonly<Record<string, unknown>>) : {};
  const scope = SCOPES.find((each) => each === fields['scope']);
  const until = isoTime(fields['until']);
  return scope === undefined || until === undefined ? 'bad' : { scope, until };
}

function sharedOk(value: unknown): value is readonly SharedPerson[] {
  return (
    Array.isArray(value) &&
    value.every((each: unknown) => {
      const fields = typeof each === 'object' && each !== null ? (each as Readonly<Record<string, unknown>>) : {};
      return (
        Object.keys(fields).length === SHARED_FIELDS &&
        typeof fields['userName'] === 'string' &&
        fields['role'] === 'operator' &&
        typeof fields['user'] === 'string'
      );
    })
  );
}

function statusOf(file: string, text: string): RelayStatus {
  const fields = objectOf(text);
  if (fields === undefined) throw new RelayFileCorrupt(file);
  const { hostId, at, state, sessions, subscribedAt, relayOff, shared, relayed } = fields;
  const capped = cappedOf(fields['capped']);
  const known = STATES.find((each) => each === state);
  if (
    typeof hostId !== 'string' ||
    isoTime(at) === undefined ||
    typeof at !== 'string' ||
    known === undefined ||
    typeof sessions !== 'number' ||
    !Number.isInteger(sessions) ||
    (subscribedAt !== undefined && isoTime(subscribedAt) === undefined) ||
    (relayOff !== undefined && relayOff !== true) ||
    (shared !== undefined && !sharedOk(shared)) ||
    (relayed !== undefined && !(typeof relayed === 'number' && Number.isInteger(relayed) && relayed >= 0)) ||
    capped === 'bad'
  )
    throw new RelayFileCorrupt(file);
  return {
    hostId,
    at,
    state: known,
    sessions,
    ...(typeof subscribedAt === 'string' ? { subscribedAt } : {}),
    ...(relayOff === true ? { relayOff } : {}),
    ...(capped === undefined ? {} : { capped }),
    ...(sharedOk(shared) ? { shared } : {}),
    ...(typeof relayed === 'number' ? { relayed } : {}),
  };
}

/** The relay's two files under `ASHA_HOME/cloud`. */
export class RelayFiles {
  constructor(private readonly dir: string) {}

  private get settingsFile(): string {
    return join(this.dir, 'relay.json');
  }

  private get statusFile(): string {
    return join(this.dir, 'relay-status.json');
  }

  /** This binding's switches: those stored for it, else live on and telemetry off. */
  async settings(hostId: string): Promise<RelaySettings> {
    const text = await readIfThere(this.settingsFile);
    const stored = text === undefined ? undefined : settingsOf(this.settingsFile, text);
    return stored?.hostId === hostId ? stored : { hostId, live: true, telemetry: false, sharing: false };
  }

  async writeSettings(settings: RelaySettings): Promise<void> {
    await this.write(this.settingsFile, settings);
  }

  /** The daemon's last status for this binding, or undefined. */
  async status(hostId: string): Promise<RelayStatus | undefined> {
    const text = await readIfThere(this.statusFile);
    const status = text === undefined ? undefined : statusOf(this.statusFile, text);
    return status?.hostId === hostId ? status : undefined;
  }

  async writeStatus(status: RelayStatus): Promise<void> {
    await this.write(this.statusFile, status);
  }

  private async write(file: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(file, `${JSON.stringify(value, null, JSON_INDENT)}\n`);
  }
}

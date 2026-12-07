// Cloud Connect 5's record of the conversations the relay itself started for an invited person (the web plan
// cloud-connect-sharing.md, "A cloud id's conversation must be one the relay started"; R46). Anyone at the machine can
// post under `c` and 31 hex characters of a real person's `cal`, so a match on `user` alone would show that forged
// conversation on the person's own website. A conversation under a cloud id is relayed only when this record holds it
// with that id, and an entry is added only after an operator's own `say` was answered by the daemon with the
// conversation's id. The file is `ASHA_HOME/cloud/started-conversations.json` beside the binding, mode 0600, written
// by writePrivateFile (synced before its rename) and naming the host id it is for; one of an earlier binding is not
// this one's. An entry is kept as long as the transcripts keep its conversation: 14 days after it was started, plus
// the day the transcripts count from.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import { writePrivateFile } from '../private-file/index.js';
import { objectOf } from './fields.js';
import { RelayFileCorrupt } from './relay-settings.js';

export interface StartedEntry {
  /** The conversation's id, as the daemon answered the relay's own `POST /v1/conversations`. */
  readonly conversation: string;
  /** The daemon user the conversation was posted as: `c` and 31 hex characters. */
  readonly user: string;
  /** When it was started, ISO 8601. */
  readonly at: string;
}

/** The record file's reads and writes, injected so the relay's tests can fail a write. */
export interface StartedStore {
  load(hostId: string): Promise<StartedEntry[]>;
  save(hostId: string, entries: readonly StartedEntry[]): Promise<void>;
}

/** The transcripts' 14 days (transcripts/index.ts) and the day they count from. */
const KEEP_DAYS = 15;
const DAY_MS = 86_400_000;
const KEEP_MS = KEEP_DAYS * DAY_MS;
const ENTRY_KEYS = ['at', 'conversation', 'user'];
const DIR_MODE = 0o700;

function entryOk(value: unknown): value is StartedEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const each = value as Readonly<Record<string, unknown>>;
  return (
    Object.keys(each).sort(byCodeUnit).join(',') === ENTRY_KEYS.join(',') &&
    typeof each['conversation'] === 'string' &&
    typeof each['user'] === 'string' &&
    typeof each['at'] === 'string' &&
    Number.isFinite(Date.parse(each['at']))
  );
}

/** The entries still within the transcripts' keeping at `now`. */
export function kept(entries: readonly StartedEntry[], now: number): StartedEntry[] {
  return entries.filter((each) => now - Date.parse(each.at) <= KEEP_MS);
}

/** `ASHA_HOME/cloud/started-conversations.json`, 0600. */
export class StartedFile implements StartedStore {
  constructor(private readonly dir: string) {}

  get file(): string {
    return join(this.dir, 'started-conversations.json');
  }

  async load(hostId: string): Promise<StartedEntry[]> {
    let text: string | undefined;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text === undefined) return [];
    const json = objectOf(text);
    const entries = json?.['entries'];
    if (json === undefined || typeof json['hostId'] !== 'string' || !Array.isArray(entries) || !entries.every(entryOk))
      throw new RelayFileCorrupt(this.file);
    return json['hostId'] === hostId ? [...entries] : [];
  }

  async save(hostId: string, entries: readonly StartedEntry[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.file, `${JSON.stringify({ hostId, entries })}\n`);
  }
}

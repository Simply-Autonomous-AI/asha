// Cloud Connect 4's record of returned files on this machine (the web plan cloud-connect-artifacts.md, "What is
// uploaded"; R4, R7, R31): one entry for every file an agent returned while file storage was on, stored or refused,
// with its id, name, type, size, SHA-256, channel, conversation, user, date and outcome. It is what a session's `list`
// and `reupload` are answered from, and it is advisory only: the cloud is always asked (R4). The file is
// `ASHA_HOME/cloud/artifact-records.json` beside the binding, mode 0600 (written by writePrivateFile), naming the host
// id it is for; one of an earlier binding is not this one's.

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { writePrivateFile } from '../private-file/index.js';
import { objectOf } from './fields.js';
import { RelayFileCorrupt } from './relay-settings.js';

/** What came of one returned file. */
export type RecordOutcome =
  | 'pending'
  | 'stored'
  | 'too_large'
  | 'over_quota'
  | 'upload_limit'
  | 'stage_limit'
  | 'not_agreed'
  | 'not_allowed'
  | 'off'
  | 'failed'
  | 'busy'
  | 'no_user'
  | 'no_grant';

const OUTCOMES: readonly RecordOutcome[] = [
  'pending',
  'stored',
  'too_large',
  'over_quota',
  'upload_limit',
  'stage_limit',
  'not_agreed',
  'not_allowed',
  'off',
  'failed',
  'busy',
  'no_user',
  'no_grant',
];

export interface ArtifactRecord {
  /** The record's own id, 32 hex: what `reupload` names. */
  readonly rid: string;
  /** The daemon's id of the returned file, from which its bytes are read again (agent-files R12a). */
  readonly fileId: string;
  /** The stored copy's id, when the cloud holds one. */
  readonly stored: string | null;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  readonly sha256: string;
  readonly channel: string;
  readonly conversation: string | null;
  /** The reply's `user`, or null for none. */
  readonly user: string | null;
  /** When the file was returned. */
  readonly at: string;
  /** When its copy was stored, which its 7 days run from. */
  readonly storedAt: string | null;
  readonly outcome: RecordOutcome;
  /**
   * The server's owner deleted the file (docs/plans/archive/files-delete-rename.md R11): the record stays, so the file is never
   * recorded again from a channel's history, and is never listed, found, read, copied or renamed.
   */
  readonly deleted?: true;
}

/** The most entries kept; the oldest go first past it (the builder's call, 2026-11-28). */
const MAX_RECORDS = 10_000;
const DIR_MODE = 0o700;

function recordOk(value: unknown): value is ArtifactRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const each = value as Readonly<Record<string, unknown>>;
  const strings = ['rid', 'fileId', 'name', 'type', 'sha256', 'channel', 'at'];
  const nullable = ['stored', 'conversation', 'user', 'storedAt'];
  return (
    strings.every((key) => typeof each[key] === 'string') &&
    nullable.every((key) => each[key] === null || typeof each[key] === 'string') &&
    typeof each['size'] === 'number' &&
    OUTCOMES.some((outcome) => outcome === each['outcome']) &&
    (each['deleted'] === undefined || each['deleted'] === true)
  );
}

/** The record file's reads and writes. */
export interface RecordStore {
  load(hostId: string): Promise<ArtifactRecord[]>;
  save(hostId: string, records: readonly ArtifactRecord[]): Promise<void>;
}

/** `ASHA_HOME/cloud/artifact-records.json`, 0600. */
export class ArtifactRecordFile implements RecordStore {
  constructor(private readonly dir: string) {}

  get file(): string {
    return join(this.dir, 'artifact-records.json');
  }

  async load(hostId: string): Promise<ArtifactRecord[]> {
    let text: string | undefined;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (text === undefined) return [];
    const json = objectOf(text);
    const records = json?.['records'];
    if (json === undefined || typeof json['hostId'] !== 'string' || !Array.isArray(records) || !records.every(recordOk))
      throw new RelayFileCorrupt(this.file);
    return json['hostId'] === hostId ? [...records] : [];
  }

  async save(hostId: string, records: readonly ArtifactRecord[]): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: DIR_MODE });
    await writePrivateFile(this.file, `${JSON.stringify({ hostId, records: records.slice(-MAX_RECORDS) })}\n`);
  }
}

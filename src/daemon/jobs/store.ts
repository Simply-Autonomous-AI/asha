// Jobs on disk (docs/plans/archive/resource-scheduler.md R18): each record at `ASHA_HOME/jobs/<channel>/<id>/job.json`, 0600,
// written whole at every change, and its folder never seen without it: the first write makes the folder in the home's
// `staging/`, the record in it, and renames the folder into place; each job's folder `<ASHA_HOME>/python-work/<pack>/<env>/jobs/<id>/` with `in/`,
// `out/` and `work/`, 0700. No text from a manifest, a request or a job becomes a path but the ids the parsers hold.

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { byCodeUnit } from '../../shared/order.js';
import type { Logger } from '../log.js';
import { harnessPaths } from '../../shared/paths.js';
import { TemporaryNotRemoved, writePrivateFile } from '../private-file/index.js';
import { pythonWorkDir } from '../python/server.js';
import { makeJobFolders } from './folder.js';
import { JOB_ID_PATTERN, JobRecordUnreadable, parseJobRecord, serializeJobRecord, type JobRecord } from './record.js';

/** A job record's file name. */
const RECORD_FILE = 'job.json';
/**
 * The agent's arguments at the start, as their canonical text whose sha256 is the record's (R29: the collect copies
 * the write paths they name). Beside the record, where no sandbox writes (R35).
 */
const ARGUMENTS_FILE = 'arguments.json';
/** A private folder's mode (R18). */
const PRIVATE_DIR = 0o700;

/** A job's folders (R18): the job folder and its three parts. */
export interface JobFolders {
  readonly dir: string;
  readonly in: string;
  readonly out: string;
  readonly work: string;
}

export interface JobStoreProps {
  readonly home: string;
  readonly logger: Logger;
}

/** The records and folders of every job of one home. */
export class JobStore {
  constructor(private readonly props: JobStoreProps) {}

  /** ASHA_HOME. */
  get home(): string {
    return this.props.home;
  }

  /** `ASHA_HOME/jobs/<channel>/<id>/`, the record's folder, where the sealed `out/` goes too (R35). */
  recordDir(channel: string, id: string): string {
    return join(this.props.home, 'jobs', channel, id);
  }

  /** `ASHA_HOME/jobs/<channel>/<id>/job.json`. */
  recordFile(channel: string, id: string): string {
    return join(this.recordDir(channel, id), RECORD_FILE);
  }

  /** The job's folders under its environment's work folder (R18); nothing is made. */
  folders(pack: string, env: string, id: string): JobFolders {
    const dir = join(pythonWorkDir(this.props.home, pack, env), 'jobs', id);
    return { dir, in: join(dir, 'in'), out: join(dir, 'out'), work: join(dir, 'work') };
  }

  /**
   * Makes the job's folders, each 0700, whatever the umask, following no link (jobs/folder.ts); an existing `work/` is
   * kept (a resume, R27). A link where a folder must be is thrown, JobFolderRefused naming it.
   */
  async makeFolders(folders: JobFolders): Promise<void> {
    await makeJobFolders(folders);
  }

  /**
   * Writes the record whole: a run-unique temporary, then a rename, 0600 (R18). The first write of a job makes its
   * folder whole before anyone can see it: a run-unique folder in the home's `staging/`, 0700, the record written in
   * it, then the folder renamed to `jobs/<channel>/<id>/` and that folder's parent synced. Its folder was made before
   * its record once, and a reader listing `jobs/<channel>/` in between found a job with no `job.json` (A21's jobs-b,
   * 2026-12-19). A failed first write removes its staged folder. Throws what the write threw.
   */
  async write(record: JobRecord): Promise<void> {
    const dir = this.recordDir(record.channel, record.id);
    const text = serializeJobRecord(record);
    if (await isEntry(dir)) {
      await writePrivateFile(join(dir, RECORD_FILE), text);
      return;
    }
    const staging = harnessPaths({ ASHA_HOME: this.props.home }).stagingDir;
    await mkdir(staging, { recursive: true });
    const staged = join(staging, `.job-${record.id}-${String(process.pid)}-${randomBytes(6).toString('hex')}`);
    await mkdir(staged, { mode: PRIVATE_DIR });
    try {
      await writePrivateFile(join(staged, RECORD_FILE), text);
      await mkdir(dirname(dir), { recursive: true, mode: PRIVATE_DIR });
      await rename(staged, dir);
    } catch (error) {
      try {
        await rm(staged, { recursive: true, force: true });
      } catch (cleanup) {
        throw new TemporaryNotRemoved(staged, cleanup, { cause: error });
      }
      throw error;
    }
    await syncDir(dirname(dir));
  }

  /** Writes the job's arguments' canonical text beside its record, 0600 (R29). Throws what the write threw. */
  async writeArguments(record: JobRecord, text: string): Promise<void> {
    await writePrivateFile(join(this.recordDir(record.channel, record.id), ARGUMENTS_FILE), text);
  }

  /**
   * The arguments job `record` was started with (R29), read back only when their sha256 is the record's
   * `argumentsSha256`. A file missing, unread or not those arguments is logged `job.record_unreadable` at error and
   * thrown as JobRecordUnreadable, naming the file and, for other arguments, both digests.
   */
  async readArguments(record: JobRecord): Promise<Readonly<Record<string, unknown>>> {
    const file = join(this.recordDir(record.channel, record.id), ARGUMENTS_FILE);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      throw this.unreadable(record.id, file, error);
    }
    const sha256 = createHash('sha256').update(text).digest('hex');
    if (sha256 !== record.argumentsSha256)
      throw this.unreadable(
        record.id,
        file,
        new Error(`not the arguments it was started with: their sha256 is ${sha256}, not ${record.argumentsSha256}`),
      );
    return JSON.parse(text) as Readonly<Record<string, unknown>>;
  }

  /**
   * The record of job `id` of `channel`, or undefined when there is none. One that does not parse is logged
   * `job.record_unreadable` at error and thrown as JobRecordUnreadable, never answered as absent (R18).
   */
  async read(channel: string, id: string): Promise<JobRecord | undefined> {
    if (!JOB_ID_PATTERN.test(id)) return undefined;
    const file = this.recordFile(channel, id);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw this.unreadable(id, file, error);
    }
    try {
      return parseJobRecord(file, text);
    } catch (error) {
      throw this.unreadable(id, file, error);
    }
  }

  /** The channels' folder names that hold a job record, in code-unit order. */
  async channels(): Promise<string[]> {
    return names(join(this.props.home, 'jobs'));
  }

  /** Every record of the home, by channel then id (the start's sweep, R26); one that does not parse is thrown. */
  async all(): Promise<JobRecord[]> {
    const records: JobRecord[] = [];
    for (const channel of await this.channels()) {
      for (const id of await names(join(this.props.home, 'jobs', channel))) {
        const record = await this.read(channel, id);
        if (record !== undefined) records.push(record);
      }
    }
    return records;
  }

  private unreadable(job: string, file: string, error: unknown): JobRecordUnreadable {
    const detail = error instanceof JobRecordUnreadable ? error.message : (error as Error).message;
    this.props.logger.error('job.record_unreadable', { job, file, error: detail });
    return error instanceof JobRecordUnreadable ? error : new JobRecordUnreadable(file, detail);
  }
}

/** Whether `path` names an entry, of any kind, not followed if a link. */
async function isEntry(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** Syncs a folder after a rename into it, so the rename survives a crash (a folder opened for reading takes fsync). */
async function syncDir(dir: string): Promise<void> {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** The folder names in `dir`, sorted in code-unit order; none when it does not exist. */
async function names(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort(byCodeUnit);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

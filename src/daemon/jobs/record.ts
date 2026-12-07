// A job's record (docs/plans/archive/resource-scheduler.md R18, R19; the build notes' "A job's record" and "States"): its
// closed schema, its parser, the allowed transitions, and the job id the daemon makes.

import { randomBytes } from 'node:crypto';

/** A job's eight states (R19): every one but the first two is terminal for its attempt. */
export const JOB_STATES = [
  'starting',
  'running',
  'succeeded',
  'failed',
  'timed_out',
  'stopped_low_memory',
  'cancelled',
  'interrupted',
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** Why a stop was asked (the build notes' `stopAsked`), or null when none was. */
// `log_unwritable` (the lead's implementation call, 2026-11-26): the job's log could not be written (R23), so its
// stderr would be lost; the job is stopped as R20 stops one, as a record that cannot be written stops it (R18).
const STOP_REASONS = ['timeout', 'low_memory', 'cancel', 'daemon_stop', 'record_unwritable', 'log_unwritable'] as const;
type StopReason = (typeof STOP_REASONS)[number];

/**
 * A job id: 16 lower-case hex characters the daemon makes (R18). Matches "9f3c2a7b1d4e5f60", not "9F3C2A7B1D4E5F60"
 * (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B16%7D%24&testString=9f3c2a7b1d4e5f60%0A9F3C2A7B1D4E5F60).
 */
export const JOB_ID_PATTERN = /^[0-9a-f]{16}$/;

/** A job id's bytes: 16 hex characters. */
const JOB_ID_BYTES = 8;
/** The record's schema version. */
const SCHEMA = 1;

interface JobFailure {
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** At most 8,192 bytes (R22). */
  readonly stderrTail: string;
  readonly reason: string;
}

interface JobOutput {
  /** Relative to `out/`. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

interface JobProgress {
  readonly step: number;
  readonly of: number;
  /** ISO 8601. */
  readonly at: string;
}

/** `ASHA_HOME/jobs/<channel>/<id>/job.json`: every key required, no other key; never an argument's value. */
export interface JobRecord {
  readonly schema: 1;
  readonly id: string;
  readonly channel: string;
  readonly module: string;
  readonly env: string;
  readonly command: string;
  readonly startedBy: { readonly recipe: string; readonly handle: string };
  readonly argumentsSha256: string;
  readonly peakGiB: number;
  readonly gpu: boolean;
  readonly floorGiB: number;
  readonly timeoutMs: number;
  readonly attempt: number;
  readonly daemon: string;
  readonly pid: number | null;
  readonly pidStartedAt: string | null;
  readonly state: JobState;
  readonly stopAsked: StopReason | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly progress: JobProgress | null;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly failure: JobFailure | null;
  readonly outputs: readonly JobOutput[] | null;
  readonly discarded: boolean;
}

/** The record's keys, in the build notes' order. */
const RECORD_KEYS = [
  'schema',
  'id',
  'channel',
  'module',
  'env',
  'command',
  'startedBy',
  'argumentsSha256',
  'peakGiB',
  'gpu',
  'floorGiB',
  'timeoutMs',
  'attempt',
  'daemon',
  'pid',
  'pidStartedAt',
  'state',
  'stopAsked',
  'startedAt',
  'endedAt',
  'progress',
  'result',
  'failure',
  'outputs',
  'discarded',
] as const;

/** A record that does not parse (R18): `job_unreadable`, never treated as absent. */
export class JobRecordUnreadable extends Error {
  readonly file: string;
  constructor(file: string, detail: string) {
    super(`job record ${file} is unreadable: ${detail}`);
    this.name = 'JobRecordUnreadable';
    this.file = file;
  }
}

const TERMINAL_UNSUCCESSFUL: readonly JobState[] = [
  'failed',
  'timed_out',
  'stopped_low_memory',
  'cancelled',
  'interrupted',
];
const STOPS: readonly JobState[] = ['timed_out', 'stopped_low_memory', 'failed', 'cancelled', 'interrupted'];

/** Whether `(from, to)` is a row of the build notes' state table (R19). */
export function allowedTransition(from: JobState, to: JobState): boolean {
  if (from === 'starting') return to === 'running' || STOPS.includes(to);
  if (from === 'running') return to === 'succeeded' || STOPS.includes(to);
  // A resume: a terminal state that is not `succeeded` starts a new attempt (R27).
  return to === 'starting' && TERMINAL_UNSUCCESSFUL.includes(from);
}

/** A new job id (R18), from `random` (8 bytes; the system's by default). */
export function newJobId(random: (n: number) => Buffer = randomBytes): string {
  return random(JOB_ID_BYTES).toString('hex');
}

type Obj = Readonly<Record<string, unknown>>;

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Reads one record's fields, each refusal naming the field. */
class Fields {
  constructor(
    private readonly file: string,
    private readonly o: Obj,
    private readonly prefix = '',
  ) {}

  fail(field: string, detail: string): never {
    throw new JobRecordUnreadable(this.file, `${this.prefix}${field} ${detail}`);
  }

  string(key: string, pattern?: RegExp): string {
    const v = this.o[key];
    if (typeof v !== 'string' || v === '' || (pattern !== undefined && !pattern.test(v)))
      this.fail(key, pattern === undefined ? 'is not a non-empty string' : `does not match ${String(pattern)}`);
    return v;
  }

  nullableString(key: string): string | null {
    return this.o[key] === null ? null : this.string(key);
  }

  integer(key: string, min: number): number {
    const v = this.o[key];
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min)
      this.fail(key, `is not an integer of at least ${String(min)}`);
    return v;
  }

  number(key: string): number {
    const v = this.o[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) this.fail(key, 'is not a number above 0');
    return v;
  }

  boolean(key: string): boolean {
    const v = this.o[key];
    if (typeof v !== 'boolean') this.fail(key, 'is not true or false');
    return v;
  }

  oneOf<T extends string>(key: string, values: readonly T[]): T {
    const v = this.o[key];
    if (typeof v !== 'string' || !(values as readonly string[]).includes(v))
      this.fail(key, `is not one of ${values.join(', ')}`);
    return v as T;
  }

  closed(key: string, keys: readonly string[]): Fields {
    const v = this.o[key];
    if (!isObj(v) || Object.keys(v).length !== keys.length || !keys.every((k) => Object.hasOwn(v, k)))
      this.fail(key, `is not an object of ${keys.join(', ')}`);
    return new Fields(this.file, v, `${this.prefix}${key}.`);
  }
}

/**
 * A sha256 in hex: matches 64 of "0-9a-f", not 63 or upper case
 * (https://regex101.com/?regex=%5E%5B0-9a-f%5D%7B64%7D%24&testString=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855).
 */
const SHA256 = /^[0-9a-f]{64}$/;

function progressOf(f: Fields): JobProgress {
  const p = f.closed('progress', ['step', 'of', 'at']);
  return { step: p.integer('step', 1), of: p.integer('of', 1), at: p.string('at') };
}

function failureOf(f: Fields, o: Obj): JobFailure {
  const p = f.closed('failure', ['exitCode', 'signal', 'stderrTail', 'reason']);
  const raw = o['failure'] as Obj;
  const exitCode = raw['exitCode'] === null ? null : p.integer('exitCode', 0);
  const tail = raw['stderrTail'];
  if (typeof tail !== 'string') f.fail('failure.stderrTail', 'is not a string');
  return { exitCode, signal: p.nullableString('signal'), stderrTail: tail, reason: p.string('reason') };
}

function outputsOf(file: string, raw: unknown): JobOutput[] {
  const list = new Fields(file, { outputs: raw });
  if (!Array.isArray(raw)) return list.fail('outputs', 'is not a list');
  return raw.map((item: unknown, i) => {
    const o = new Fields(file, { [`outputs[${String(i)}]`]: item }).closed(`outputs[${String(i)}]`, [
      'path',
      'size',
      'sha256',
    ]);
    return { path: o.string('path'), size: o.integer('size', 0), sha256: o.string('sha256', SHA256) };
  });
}

/** Parses `text`, the record at `file` (R18), or throws JobRecordUnreadable naming the field. */
export function parseJobRecord(file: string, text: string): JobRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new JobRecordUnreadable(file, `it is not JSON (${(error as Error).message})`);
  }
  if (!isObj(raw)) throw new JobRecordUnreadable(file, 'it is not an object');
  const keys = Object.keys(raw);
  const unknown = keys.find((k) => !(RECORD_KEYS as readonly string[]).includes(k));
  if (unknown !== undefined) throw new JobRecordUnreadable(file, `${unknown} is not a field of a job record`);
  const missing = RECORD_KEYS.find((k) => !Object.hasOwn(raw, k));
  if (missing !== undefined) throw new JobRecordUnreadable(file, `${missing} is missing`);
  const f = new Fields(file, raw);
  if (raw['schema'] !== SCHEMA) f.fail('schema', `is not ${String(SCHEMA)}`);
  const by = f.closed('startedBy', ['recipe', 'handle']);
  const result = raw['result'];
  if (result !== null && !isObj(result)) f.fail('result', 'is not an object or null');
  return {
    schema: SCHEMA,
    id: f.string('id', JOB_ID_PATTERN),
    channel: f.string('channel'),
    module: f.string('module'),
    env: f.string('env'),
    command: f.string('command'),
    startedBy: { recipe: by.string('recipe'), handle: by.string('handle') },
    argumentsSha256: f.string('argumentsSha256', SHA256),
    peakGiB: f.number('peakGiB'),
    gpu: f.boolean('gpu'),
    floorGiB: f.integer('floorGiB', 1),
    timeoutMs: f.integer('timeoutMs', 1),
    attempt: f.integer('attempt', 1),
    daemon: f.string('daemon'),
    pid: raw['pid'] === null ? null : f.integer('pid', 1),
    pidStartedAt: f.nullableString('pidStartedAt'),
    state: f.oneOf('state', JOB_STATES),
    stopAsked: raw['stopAsked'] === null ? null : f.oneOf('stopAsked', STOP_REASONS),
    startedAt: f.string('startedAt'),
    endedAt: f.nullableString('endedAt'),
    progress: raw['progress'] === null ? null : progressOf(f),
    result: result === null ? null : (result as Obj),
    failure: raw['failure'] === null ? null : failureOf(f, raw),
    outputs: raw['outputs'] === null ? null : outputsOf(file, raw['outputs']),
    discarded: f.boolean('discarded'),
  };
}

/** The record file's indent. */
const INDENT = 2;

/** The record as it is written: the build notes' key order, two spaces, a newline at the end. */
export function serializeJobRecord(record: JobRecord): string {
  const ordered = Object.fromEntries(RECORD_KEYS.map((k) => [k, record[k]]));
  return `${JSON.stringify(ordered, null, INDENT)}\n`;
}

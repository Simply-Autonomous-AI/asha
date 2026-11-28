// The daemon's one logging facade (PRINCIPLES §11). Every record is one JSON
// line in <home>/logs/daemon.jsonl, echoed to stderr so `asha --server` in a
// terminal shows it live. The 3am query:
//
//   jq -c 'select(.level=="error")' ~/.simplyautonomous/harness/logs/daemon.jsonl

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

import {
  recordJson,
  serializeError as serializeErrorIn,
  type ErrorForm,
  type SerializedError,
} from '../shared/log-record.js';
import { jsonVisible } from '../shared/visible.js';

export type LogLevel = 'info' | 'warn' | 'error';

export type LogFields = Readonly<Record<string, unknown>>;

/**
 * Every Error in a record's fields, at any level and in any field, at any depth, is written as `serializeError` writes
 * it; a field JSON cannot write (a circular object, a BigInt) is written as its type, and the rest of the record whole.
 * A record its file cannot take is still echoed, with `unwritten`, why, and the write's failure thrown to the caller.
 */
export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  /** `error` is serialized with its name, message, stack, cause chain and an AggregateError's inner errors. */
  error(event: string, fields: LogFields & { readonly error: unknown }): void;
}

/**
 * The daemon's errors keep their stacks, and a thrown value that is no Error is written as its JSON text, an Error
 * inside it written whole.
 */
const FORM: ErrorForm = { stacks: true, other: 'json' };

export interface JsonLinesLoggerProps {
  readonly file: string;
  readonly echo: (line: string) => void;
  readonly clock: () => Date;
}

export class JsonLinesLogger implements Logger {
  constructor(private readonly props: JsonLinesLoggerProps) {}

  info(event: string, fields: LogFields = {}): void {
    this.write('info', event, fields);
  }

  warn(event: string, fields: LogFields = {}): void {
    this.write('warn', event, fields);
  }

  error(event: string, fields: LogFields & { readonly error: unknown }): void {
    this.write('error', event, { ...fields, error: serializeError(fields.error) });
  }

  private line(ts: string, level: LogLevel, event: string, fields: LogFields): string {
    // ts, level and event lead the line, and are set again after the fields so no field can overwrite them; every Error
    // in a field written whole; a field JSON cannot write, as its type (recordJson).
    // Every character a reader cannot see written as its JSON escape (jsonVisible): a line is echoed to the terminal,
    // and a field may hold what a module wrote — its stderr, its own failure's detail — whose C1 controls and direction
    // overrides JSON.stringify leaves raw (the modules-install fix's leftovers). The line parses to the same record.
    return jsonVisible(recordJson({ ts, level, event }, fields, FORM));
  }

  private write(level: LogLevel, event: string, fields: LogFields): void {
    const ts = this.props.clock().toISOString();
    const line = this.line(ts, level, event, fields);
    try {
      this.append(line);
    } catch (failure) {
      // A record the file cannot take (EACCES, ENOSPC, EROFS) is often the very failure being reported: it is echoed
      // all the same — on stderr, which a daemon the CLI started writes to logs/server.log — with `unwritten`, why the
      // file could not take it, and the write's failure thrown on to the caller. (Before 2026-10-23 it was echoed
      // nowhere, and lost from both: the cleanup review's R2-DESIGN-018.)
      this.props.echo(this.line(ts, level, event, { ...fields, unwritten: serializeError(failure) }));
      throw failure;
    }
    this.props.echo(line);
  }

  /**
   * The line appended to the file. Synchronous on purpose: a record must be on disk before a crash that follows it, or
   * the crash erases its own explanation.
   */
  private append(line: string): void {
    try {
      appendFileSync(this.props.file, `${line}\n`);
    } catch (error) {
      // A home with no logs/ yet (one a module command, or `--set-secret`, made before any daemon ran): its folder is
      // made, never the home above it, which ensureHome makes 0700 — so with no home this still fails ENOENT.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      mkdirSync(dirname(this.props.file));
      appendFileSync(this.props.file, `${line}\n`);
    }
  }
}

/** `error` as the daemon's records write it (src/shared/log-record.ts, the walk both facades share). */
export function serializeError(error: unknown): SerializedError | string {
  return serializeErrorIn(error, FORM);
}

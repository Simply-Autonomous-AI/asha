// The file a child process's output is appended to — a launched process's log, a streamed command's standard error —
// and the end that waits for it. A process's end is settled only once its file is closed after its last write, so
// whatever reads the file after that end reads all of it (the process-launcher flake: a log read once `exited` had
// settled lacked the stderr line the process printed last); and a write that failed is that end's failure, never an
// 'error' event nobody listens for, which Node throws as an uncaught exception past the logging facade (PRINCIPLES §11).

import { createWriteStream, type WriteStream } from 'node:fs';

/**
 * A process's output file could not be written: names the file, what the process itself did, and the write's error (the
 * cause). Its errors are the process's own failure, if it failed, then the write's, so the log writes both whole; and a
 * caller that branches on how the process ended finds that failure in `processError`, its type and cause kept
 * (R2-DESIGN-039: only its message was).
 */
export class LogWriteFailed extends AggregateError {
  /** The failure the process's end would otherwise have rejected with (a timeout, say); undefined when it exited. */
  readonly processError: Error | undefined;

  constructor(
    readonly logFile: string,
    /** What the process did, as its end would otherwise have said: its exit, described, or the failure it rejects with. */
    outcome: string | Error,
    cause: Error,
  ) {
    const said = typeof outcome === 'string' ? outcome : outcome.message;
    super(
      typeof outcome === 'string' ? [cause] : [outcome, cause],
      `${said}, and its log file ${logFile} could not be written: ${cause.message}`,
      { cause },
    );
    this.name = 'LogWriteFailed';
    this.processError = typeof outcome === 'string' ? undefined : outcome;
  }
}

/** A file a process's output is appended to (`openOutputLog`). */
export interface OutputLog {
  readonly path: string;
  /** Where the output is piped or written. Once a write has failed it is destroyed, and takes no more. */
  readonly stream: WriteStream;
  /** Ends the stream; resolves once the file is closed, after its last write, with the write's failure if one failed. */
  close(): Promise<Error | undefined>;
}

/**
 * Opens `path` for appending. `onFailure` runs once, when a write first fails (the file cannot be opened, the disk is
 * full) — after any `Readable.pipe` into it has unpiped and paused its source, since pipe puts its own error handler
 * first (`prependListener(dest, 'error', onerror)`, and onerror's unpipe pauses a source left with no destination:
 * Readable.prototype.pipe and unpipe in Node v22.13.1's source, read 2026-10-23).
 */
export function openOutputLog(path: string, onFailure: () => void = () => undefined): OutputLog {
  const stream = createWriteStream(path, { flags: 'a' });
  let failure: Error | undefined;
  // 'close' is a file write stream's last event, after 'finish' (every write done) and after 'error' alike: its
  // autoClose closes the file "on 'error' or 'finish'", and its emitClose then emits 'close' (both on by default:
  // nodejs.org/docs/latest-v22.x/api/fs.html#fscreatewritestreampath-options; Writable 'close': "no more events will
  // be emitted", api/stream.html; read 2026-10-23). Listened for from the start, since a stream that failed closes
  // then, perhaps long before the process ends.
  const closed = new Promise<void>((resolve) => {
    stream.once('close', resolve);
  });
  // Emitted once at most: a stream's errors reach 'error' through destroy() and errorOrDestroy(), each of which does
  // nothing to a stream already destroyed (Node v22.13.1's internal/streams/destroy.js, read 2026-10-23).
  stream.on('error', (error) => {
    failure = error;
    onFailure();
  });
  return {
    path,
    stream,
    close: async () => {
      // A stream already failed ignores end(): Writable.prototype.end given no callback does nothing on an errored
      // stream (Node v22.13.1's source, read 2026-10-23).
      stream.end();
      await closed;
      return failure;
    },
  };
}

/** How a process ended, before its output file is closed: the value its end resolves with, or the error it rejects with. */
export type ProcessOutcome<T> = { readonly value: T } | { readonly error: Error };

/**
 * A process's end, settled once `log` (if any) is closed after its last write: `outcome` as it is, or — when a write
 * to the log failed — LogWriteFailed, naming the outcome too (an exit described by `ran`) and carrying a failed one
 * whole, so neither failure is lost.
 */
export async function settleAfterLog<T>(
  log: OutputLog | undefined,
  outcome: ProcessOutcome<T>,
  ran: (value: T) => string,
): Promise<T> {
  if (log !== undefined) {
    const failure = await log.close();
    if (failure !== undefined)
      throw new LogWriteFailed(log.path, 'error' in outcome ? outcome.error : ran(outcome.value), failure);
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

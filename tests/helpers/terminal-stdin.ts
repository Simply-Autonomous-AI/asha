// A terminal's standard input for the CLI's unit tests, read by the CLI's own line reader, so a test sees what a
// command leaves listening on it once it is done.

import { PassThrough } from 'node:stream';

import { readLines } from '../../src/cli/interactive.js';

/**
 * What a command left on its standard input: the listeners still attached, whether it is paused, and whether it was
 * destroyed before its end (an input that ended is destroyed by the stream itself, and reads nothing more anyway).
 */
export interface StdinLeft {
  readonly listeners: { readonly data: number; readonly end: number; readonly error: number };
  readonly paused: boolean;
  readonly destroyedBeforeItsEnd: boolean;
}

/**
 * A standard input every command must leave as this: nothing listening, the stream paused — so a terminal's stdin
 * holds the process no longer — and never destroyed before its end, so a later question still reads it (the owner's
 * `--cloud channels on`, 2026-12-01).
 */
export const STDIN_RELEASED: StdinLeft = {
  listeners: { data: 0, end: 0, error: 0 },
  paused: true,
  destroyedBeforeItsEnd: false,
};

/**
 * A terminal's standard input, read by the CLI's own readLines (src/cli/interactive.ts): `typed` and its newline,
 * the stream left open after it as a terminal leaves it — or, with `undefined`, ended at once, as Ctrl-D ends it.
 * `left()` says what the command left on it: a data listener left on a terminal's stdin keeps the process from
 * exiting after its command is done (the round-1 code review of 2026-11-05, R1-RELIABILITY-001 and -002).
 */
export function terminalStdin(typed: string | undefined): {
  readonly input: { readonly lines: AsyncIterable<string>; readonly isTerminal: true };
  readonly left: () => StdinLeft;
} {
  const stream = new PassThrough();
  if (typed === undefined) stream.end();
  else stream.write(`${typed}\n`);
  return {
    input: { lines: readLines(stream), isTerminal: true },
    left: () => ({
      listeners: {
        data: stream.listenerCount('data'),
        end: stream.listenerCount('end'),
        error: stream.listenerCount('error'),
      },
      paused: stream.isPaused(),
      destroyedBeforeItsEnd: stream.destroyed && !stream.readableEnded,
    }),
  };
}

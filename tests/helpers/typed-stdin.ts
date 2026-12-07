// A terminal's standard input that a test types into one line per read, through the CLI's own line reader
// (src/cli/interactive.ts readLines) over a real stream, so a command that asks two questions in a row reads the
// second through what the first left of its input (the owner's `--cloud channels on`, 2026-12-01: the first question's
// read destroyed stdin, and a fake that handed out lines without a stream never saw it).

import { PassThrough } from 'node:stream';

import { readLines } from '../../src/cli/interactive.js';

/**
 * The lines of `typed`, one written to the stream as each read asks for it: a string is a line typed and Enter, `null`
 * a Ctrl-C (`interrupt` is called, and the read waits until the command ends it), and the end of `typed` the end of
 * input (Ctrl-D). `onRead` is called at each read. `typed` is consumed as it is read, so a test can see what was left.
 */
export function typedLines(
  typed: (string | null)[],
  interrupt: () => void,
  onRead: () => void = () => undefined,
): AsyncIterable<string> {
  const stream = new PassThrough();
  const source = readLines(stream);
  let ended = false;
  return {
    [Symbol.asyncIterator]: () => {
      const reader = source[Symbol.asyncIterator]();
      return {
        next: () => {
          onRead();
          const line = typed.shift();
          if (line === null) interrupt();
          else if (line !== undefined) stream.write(`${line}\n`);
          else if (!ended) {
            ended = true;
            stream.end();
          }
          return reader.next();
        },
        return: () => {
          if (reader.return === undefined)
            throw new Error("readLines' return is missing; CliInput's contract does not hold");
          return reader.return();
        },
      };
    },
  };
}

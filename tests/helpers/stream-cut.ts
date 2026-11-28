// A control stream's route that throws once its 200 has gone: the server's catch logs http.handler_failed and cuts the
// connection, so no client reads the stream as ended whole (PRINCIPLES §9, §11). What a test of that needs: the stream
// read up to the throw and past it, and the daemon's log failing as its own does.

import { vi } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import type { RecordingLogger } from './fakes.js';

/**
 * How a stream read past its route's throw ended: `cut`, the error its read rejected with as cutText gives it, or
 * `ended`, a clean end's text.
 */
export type StreamEnd = { readonly cut: string } | { readonly ended: string };

/**
 * A read's rejection as text: its name and message, then its cause's code and message — what the CLI's streamCut
 * reads to tell a cut connection (`TypeError: terminated`, caused by `UND_ERR_SOCKET`) from any other failure.
 */
function cutText(error: unknown): string {
  // No shape is assumed: any other rejection says `undefined` where it differs, and the test's exact text fails.
  const { name, message, cause } = error as { name: unknown; message: unknown; cause: unknown };
  const { code, message: why } = Object(cause) as { code: unknown; message: unknown };
  return `${String(name)}: ${String(message)} (${String(code)}: ${String(why)})`;
}

/**
 * A streamed answer's first read, taken before `fail` makes its route throw, then the rest read to its end. The first
 * read comes first because a body cut while bytes wait in it drops them: read after the cut, they would be lost.
 */
export async function readThenFail(
  response: Response,
  fail: () => void,
): Promise<{ readonly first: string; readonly then: StreamEnd }> {
  // Typed on the body's bytes, as server-files.test.ts's readToCut is, so the reads below are not unsafe.
  const reader = (present(response.body, 'response.body') as ReadableStream<Uint8Array>).getReader();
  const text = new TextDecoder();
  const head = await reader.read();
  // A body that ended at once has no value: decoded, that is ''.
  const first = text.decode(head.value, { stream: true });
  fail();
  let rest = '';
  for (;;) {
    const read = await reader.read().then(
      (r) => ({ r }),
      (error: unknown) => ({ error }),
    );
    if ('error' in read) return { first, then: { cut: cutText(read.error) } };
    if (read.r.done) return { first, then: { ended: rest + text.decode() } };
    rest += text.decode(read.r.value, { stream: true });
  }
}

/** What appendFileSync throws on a full disk: the daemon's log (JsonLinesLogger) rethrows any append error but ENOENT. */
export function diskFull(): Error {
  return Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
}

/**
 * The harness's logger with its `error` record of `event` failing as the daemon's own does when its append fails:
 * `thrown` is thrown and nothing recorded; every other record is kept. The spy is returned, for its whole call list.
 */
export function failingErrorRecord(logger: RecordingLogger, event: string, thrown: Error) {
  const record = logger.error.bind(logger);
  return vi.spyOn(logger, 'error').mockImplementation((name, fields) => {
    if (name === event) throw thrown;
    record(name, fields);
  });
}

/**
 * The unhandled rejections while a test runs (vitest reports each as an error as well): `seen`, each also aborting
 * `signal`, so a request one leaves unanswered ends at once rather than at the test's timeout. `settled` lets a
 * rejection of the tick just run surface first (Node reports one once its microtasks have run); `stop` removes the
 * listener, and is the test's to call in its `finally`.
 */
export function unhandledRejections(): {
  readonly signal: AbortSignal;
  readonly seen: unknown[];
  settled(): Promise<void>;
  stop(): void;
} {
  const aborting = new AbortController();
  const seen: unknown[] = [];
  const listener = (reason: unknown): void => {
    seen.push(reason);
    aborting.abort(reason);
  };
  process.on('unhandledRejection', listener);
  return {
    signal: aborting.signal,
    seen,
    settled: () =>
      new Promise((resolve) => {
        setImmediate(resolve);
      }),
    stop: () => {
      process.off('unhandledRejection', listener);
    },
  };
}

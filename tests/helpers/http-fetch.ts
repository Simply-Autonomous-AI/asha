// A `fetch` over node:http, for a test that fakes the global timers while it talks to a real loopback server (debt D277).
//
// Node's own fetch is undici, and undici 6.22 and later (Node 22.23's is 6.28; the Mac's Node 22.13 carries 6.21, which
// does not) arms its connection, header and keep-alive timeouts through the *global* setTimeout, read at the moment of
// each call. A test that runs `vi.useFakeTimers({ toFake: ['setTimeout'] })` then fakes undici's clock too: a request on
// a connection that is not yet open waits on a timer that never fires (a real 6 s before the connect goes through in
// server-jobs.test.ts, and in daemon-stop.test.ts the request never leaves). node:http arms its sockets' timeouts on
// Node's internal timers, which a fake never touches. The product takes `fetch` as a dependency (PRINCIPLES §10), so
// such a test hands it this one and uses it for its own requests; the product's code is the same.
//
// It sends a request whose body is text or none, which is every request those tests make; anything else throws.

import { request } from 'node:http';
import { Readable } from 'node:stream';

const SWITCHING_PROTOCOLS = 101;
const NO_CONTENT = 204;
const RESET_CONTENT = 205;
const NOT_MODIFIED = 304;
/** The statuses a Response cannot carry a body with. */
const NO_BODY = new Set([SWITCHING_PROTOCOLS, NO_CONTENT, RESET_CONTENT, NOT_MODIFIED]);

/** A header's values as a list: node gives a repeated header as an array, an absent one as undefined. */
const valuesOf = (value: string | string[] | undefined): string[] => [value ?? []].flat();

/** The response headers as Headers entries. */
const entriesOf = (headers: Record<string, string | string[] | undefined>): [string, string][] =>
  Object.entries(headers).flatMap(([name, value]): [string, string][] =>
    valuesOf(value).map((each): [string, string] => [name, each]),
  );

/** `fetch` for an http:// URL, over node:http, abortable by `init.signal`, answering a streamed body. */
export const httpFetch: typeof fetch = (input, init) =>
  new Promise<Response>((resolve, reject) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = init?.body ?? undefined;
    if (body !== undefined && typeof body !== 'string') throw new TypeError('httpFetch sends a text body or none');
    const sent = request(
      url,
      {
        method: init?.method ?? 'GET',
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(init?.signal === null || init?.signal === undefined ? {} : { signal: init.signal }),
      },
      (answer) => {
        const status = answer.statusCode ?? 0;
        resolve(
          new Response(NO_BODY.has(status) ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>), {
            status,
            headers: new Headers(entriesOf(answer.headers)),
          }),
        );
      },
    );
    sent.on('error', reject);
    sent.end(body);
  });

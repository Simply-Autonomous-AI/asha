/**
 * A download's wait for room (A12, 2026-11-30): each backpressured write of `GET /v1/files/<id>` waits for `drain` or
 * `close`, and the wait it did not need is removed with it. The daemon's log of A12 step 1 held "MaxListenersExceeded:
 * 11 error listeners added to [ServerResponse]": each wait had left its `close` listener, and the `error` listener
 * `events.once` adds beside it, on the response until the response closed.
 */

import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { drainOrClose } from '../../src/daemon/server.js';

describe('drainOrClose', () => {
  it('leaves no listener behind after a thousand waits, each ended by drain', async () => {
    const res = new EventEmitter();
    const before = {
      error: res.listenerCount('error'),
      close: res.listenerCount('close'),
      drain: res.listenerCount('drain'),
    };
    for (let i = 0; i < 1000; i += 1) {
      const waited = drainOrClose(res);
      res.emit('drain');
      await waited;
    }
    expect({
      error: res.listenerCount('error'),
      close: res.listenerCount('close'),
      drain: res.listenerCount('drain'),
    }).toEqual(before);
  });

  it('ends on close too, and then leaves nothing behind either', async () => {
    const res = new EventEmitter();
    const waited = drainOrClose(res);
    res.emit('close');
    await waited;
    expect([res.listenerCount('error'), res.listenerCount('close'), res.listenerCount('drain')]).toEqual([0, 0, 0]);
  });

  it("rejects with the response's error, and leaves nothing behind", async () => {
    const res = new EventEmitter();
    const waited = drainOrClose(res);
    res.emit('error', new Error('reset'));
    await expect(waited).rejects.toThrow('reset');
    expect([res.listenerCount('error'), res.listenerCount('close'), res.listenerCount('drain')]).toEqual([0, 0, 0]);
  });
});

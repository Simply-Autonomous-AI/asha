// Who may use an application with an API from the website, as the channel relay reads it, and the end of that right
// (docs/plans/chat.md, Part 2, T9; R92, R136, R183, R195, R220): the website's access read with the mode at every tick
// from what `webAccessOf` is made of, the applications' switch among it; the API's lane shut at an off of the switch
// alone, with every call's end a bare `switch_off` and the channels left as they were; a call the access can only
// refuse ended here, before any key, `switch_off` while off and `input_off` under watch for all but `GET`; the old
// path's actions refused on the channel of an application with an API, nothing asked of the daemon; and a shared person
// told gone only when the mint's own list stops naming them, never when an `end` alone took them out.

import { describe, expect, it } from 'vitest';

import { sharedUserOf } from '../../src/shared/shared-user.js';
import { present } from '../../src/shared/assert-present.js';
import type { ApiRequest } from '../../src/daemon/cloud/api-frames.js';
import { world, type World } from '../helpers/channel-relay-world.js';

/** The relay's tick of the mode, and of the website's access with it. */
const TICK_MS = 2_000;
/** A `cal`: 40 lower-case hex characters, one pair repeated. */
const CAL_PAIRS = 20;
const OP_A = 'a1'.repeat(CAL_PAIRS);
const OP_B = 'b2'.repeat(CAL_PAIRS);
const OK = 200;
/** An answer's first part of two, and of one. */
const FIRST_OF_TWO = { part: 0, status: OK, parts: 2 } as const;
const ONLY = { part: 0, status: OK, parts: 1 } as const;
const SECOND_ACTION = 2;
/** What a call is refused before it is handed on: nothing of it ran (session-rules.ts). */
const SWITCH_OFF_REFUSED = {
  code: 'switch_off',
  message: "The website's access to this server is off; the owner can switch it on with asha --cloud.",
  retryable: false,
};
const INPUT_OFF_REFUSED = {
  code: 'input_off',
  message:
    "This server's channels are watch only, so nothing can be changed from the website; the owner can switch it on with asha --cloud.",
  retryable: false,
};
/** What a call in flight is told when the website's input, or its access, goes: it may already have run (R237). */
const INPUT_OFF_IN_FLIGHT = {
  code: 'input_off',
  message: "The website's input was turned off while the call ran: what it asked may already have been done.",
  retryable: false,
};
const SWITCH_OFF_IN_FLIGHT = {
  code: 'switch_off',
  message:
    "The website's switch was turned off, so the call was ended: if it had reached the application, what it asked may already have been done.",
  retryable: false,
};

async function started(): Promise<World> {
  const w = world();
  w.apiApps.add('counter');
  await w.relay.start();
  w.open('s1');
  return w;
}

async function tick(w: World): Promise<void> {
  await w.clock.advance(TICK_MS);
}

function call(method: ApiRequest['method'], id = 'c1'): ApiRequest {
  return { id, method, target: '/v1/apps/counter/api/counters' };
}

describe('the old path on the channel of an application with an API (R92)', () => {
  it.each([
    ['subscribe', { a: 'subscribe', channel: 'app-counter', details: false }],
    ['say', { a: 'say', channel: 'app-counter', text: 'hello', thread: 't1' }],
    ['answer', { a: 'answer', channel: 'app-counter', conversation: 'm-1', text: 'yes' }],
    ['stop', { a: 'stop', channel: 'app-counter' }],
  ] as const)('refuses %s, and nothing is asked of the daemon', async (_name, action) => {
    const w = await started();
    const before = [...w.daemon.requests];
    await w.act('s1', 1, action);
    expect(w.frames('s1', 'ch_reply')).toEqual([
      { k: 'ch_reply', id: 1, ok: false, why: 'refused', detail: 'This application is used through its own page.' },
    ]);
    expect(w.daemon.requests).toEqual(before);
    expect(w.daemon.bodies).toEqual([]);
  });

  it('refuses it for the owner and a shared person alike, and leaves the channel of an application without an API to the old path', async () => {
    const w = await started();
    w.open('s2', { role: 'operator', cal: OP_A });
    await w.act('s2', 1, { a: 'subscribe', channel: 'app-counter', details: false });
    expect(w.frames('s2', 'ch_reply')).toMatchObject([{ id: 1, ok: false, why: 'refused' }]);
    await w.act('s1', SECOND_ACTION, { a: 'subscribe', channel: 'app-image-generation', details: false });
    expect(w.frames('s1', 'ch_reply').find((each) => each['id'] === SECOND_ACTION)).not.toMatchObject({
      why: 'refused',
    });
  });
});

describe("the website's access, read with the mode at every tick (T9)", () => {
  it('tells the daemon each change of it: on at the first read, off with the apps switch, watch with the mode', async () => {
    const w = await started();
    expect(w.accessTold).toEqual(['on']);
    w.appsOn = false;
    await tick(w);
    w.appsOn = true;
    await tick(w);
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await tick(w);
    w.stage = false;
    await tick(w);
    expect(w.accessTold).toEqual(['on', 'off', 'on', 'watch', 'off']);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.web_access').map((each) => each.fields)).toEqual([
      { access: 'on' },
      { access: 'off' },
      { access: 'on' },
      { access: 'watch' },
      { access: 'off' },
    ]);
  });

  it('reads settings that are not there, an unbound home or a damaged file alike (settingsNow), as off, told once', async () => {
    const w = await started();
    w.settings = undefined;
    await tick(w);
    await tick(w);
    expect(w.accessTold).toEqual(['on', 'off']);
  });

  it("shuts the API's lane at the apps switch's off alone: every call's end a bare switch_off, the channels untouched", async () => {
    const w = await started();
    expect(w.relay.queueApi('s1', 'api_res', { id: 'c1', text: '{', ...FIRST_OF_TWO }, false)).toBe(true);
    let looked = 0;
    w.relay.onApiCut('s1', () => {
      looked += 1;
    });
    w.appsOn = false;
    await tick(w);
    expect(looked).toBe(1);
    expect(w.relay.apiSwitch('s1')).toEqual({ off: true, cut: new Map() });
    expect(w.relay.queueApi('s1', 'api_res', { id: 'c2', text: 'x', ...ONLY }, false)).toBe(false);
    expect(w.frames('s1', 'ch_list')).toEqual([]);
    expect(w.relay.counts.get('relay-off')).toBeUndefined();
  });
});

describe('a call the access can only refuse, decided before it is handed on (R220)', () => {
  it('refuses every call while the access is off, GET too, switch_off, and logs it', async () => {
    const w = await started();
    w.appsOn = false;
    await tick(w);
    expect(w.relay.apiRefusal('s1', call('GET'))).toEqual(SWITCH_OFF_REFUSED);
    expect(w.logger.entries.filter((each) => each.event === 'cloud.api_refused').map((each) => each.fields)).toEqual([
      { cal: 'cal-s1', access: 'off' },
    ]);
  });

  it('under watch refuses every call but GET as input_off, and hands GET on', async () => {
    const w = await started();
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await tick(w);
    expect(w.relay.apiRefusal('s1', call('GET', 'g1'))).toBeUndefined();
    expect(
      ['POST', 'PATCH', 'DELETE'].map((method, at) =>
        w.relay.apiRefusal('s1', call(method as 'POST', `w${String(at)}`)),
      ),
    ).toEqual([INPUT_OFF_REFUSED, INPUT_OFF_REFUSED, INPUT_OFF_REFUSED]);
  });

  it('hands every call on while the access is on, and decides none of a session that is not open (the sink does)', async () => {
    const w = await started();
    expect(w.relay.apiRefusal('s1', call('POST'))).toBeUndefined();
    expect(w.relay.apiRefusal('s9', call('POST'))).toBeUndefined();
    w.appsOn = false;
    await tick(w);
    expect(w.relay.apiRefusal('s9', call('GET'))).toBeUndefined();
  });
});

describe('the calls in flight when the website takes its input back (R183, R237)', () => {
  it("has every write in flight ended at the tick that reads watch, its words saying it may have run; at off the lane's cut ends every call", async () => {
    const w = await started();
    w.settings = { ...present(w.settings, 'the settings'), mode: 'watch' };
    await tick(w);
    expect(w.writesCut).toEqual([INPUT_OFF_IN_FLIGHT]);
    w.settings = { ...present(w.settings, 'the settings'), mode: 'on' };
    await tick(w);
    w.appsOn = false;
    await tick(w);
    expect(w.writesCut).toEqual([INPUT_OFF_IN_FLIGHT]);
  });

  it('says of a call the off ended that what it asked may already have been done, never that it was not sent', async () => {
    const w = await started();
    w.appsOn = false;
    await tick(w);
    expect(w.relay.apiSwitchOff('s1', 'c1', 0, false)).toBe(true);
    await w.clock.advance(0);
    expect(w.frames('s1', 'api_end')).toEqual([{ k: 'api_end', id: 'c1', count: 0, failure: SWITCH_OFF_IN_FLIGHT }]);
  });
});

describe('a shared person whose share ended (R50, R136)', () => {
  it("is told gone once the mint's own list stops naming them, and never for a list an end alone changed", async () => {
    const w = await started();
    w.minted = [
      { cal: OP_A, role: 'operator', userName: 'a' },
      { cal: OP_B, role: 'operator', userName: 'b' },
    ];
    await tick(w);
    // An `end` takes a caller out of the held list at once, which is not the mint's: nothing is told.
    w.grants = [{ cal: OP_B, role: 'operator', userName: 'b' }];
    await tick(w);
    expect(w.leftTold).toEqual([]);
    w.minted = [{ cal: OP_B, role: 'operator', userName: 'b' }];
    await tick(w);
    await tick(w);
    expect(w.leftTold).toEqual([sharedUserOf(OP_A)]);
    w.minted = [];
    await tick(w);
    expect(w.leftTold).toEqual([sharedUserOf(OP_A), sharedUserOf(OP_B)]);
  });

  it('is told gone at once when sharing is turned off, though the mint still lists them, and not again when it is back on (R50, R237)', async () => {
    const w = await started();
    w.minted = [{ cal: OP_A, role: 'operator', userName: 'a' }];
    await tick(w);
    w.sharingOn = false;
    await tick(w);
    expect(w.leftTold).toEqual([sharedUserOf(OP_A)]);
    w.sharingOn = true;
    await tick(w);
    expect(w.leftTold).toEqual([sharedUserOf(OP_A)]);
  });

  it('is told gone while the access is off too: the list is read at every tick', async () => {
    const w = await started();
    w.minted = [{ cal: OP_A, role: 'operator', userName: 'a' }];
    await tick(w);
    w.appsOn = false;
    await tick(w);
    w.minted = [];
    await tick(w);
    expect(w.leftTold).toEqual([sharedUserOf(OP_A)]);
  });

  it('is told gone when the mint lists them as a viewer only: a viewer holds no prompt', async () => {
    const w = await started();
    w.minted = [{ cal: OP_A, role: 'operator', userName: 'a' }];
    await tick(w);
    w.minted = [{ cal: OP_A, role: 'viewer', userName: 'a' }];
    await tick(w);
    expect(w.leftTold).toEqual([sharedUserOf(OP_A)]);
  });
});

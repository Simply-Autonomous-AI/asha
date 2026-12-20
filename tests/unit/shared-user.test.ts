// A shared person's daemon user (CC5 R12; the web plan's "Whose conversations"): `c` and 31 lower-case hex characters.
// `isSharedUser` is that rule; `sharedUserOf` makes such a user from a 40 hex `cal` and throws on any other `cal`, and
// what it returns or throws is unchanged by where it lives.

import { describe, expect, it } from 'vitest';

import * as sdk from '../../src/agent-sdk/index.js';
import { isSharedUser, sharedUserOf } from '../../src/shared/shared-user.js';

const THIRTY_ONE_HEX = '0123456789abcdef0123456789abcde';
const FORTY_HEX = '0123456789abcdef0123456789abcdef01234567';

describe('isSharedUser', () => {
  it('the agent SDK exports the same isSharedUser, so an agent image can ask it', () => {
    expect(sdk.isSharedUser).toBe(isSharedUser);
  });

  it('c and 31 lower-case hex is shared', () => {
    expect(isSharedUser(`c${THIRTY_ONE_HEX}`)).toBe(true);
  });

  it('30, 32, upper-case hex, a login name and the empty id are not shared', () => {
    expect(isSharedUser(`c${THIRTY_ONE_HEX.slice(1)}`)).toBe(false);
    expect(isSharedUser(`c${THIRTY_ONE_HEX}0`)).toBe(false);
    expect(isSharedUser(`c${THIRTY_ONE_HEX.toUpperCase()}`)).toBe(false);
    expect(isSharedUser('alice')).toBe(false);
    expect(isSharedUser('')).toBe(false);
  });
});

describe('sharedUserOf', () => {
  it('sharedUserOf(cal) is shared', () => {
    expect(isSharedUser(sharedUserOf(FORTY_HEX))).toBe(true);
    expect(sharedUserOf(FORTY_HEX)).toBe(`c${THIRTY_ONE_HEX}`);
  });

  it('still throws on a cal that is not 40 lower-case hex characters', () => {
    expect(() => sharedUserOf(FORTY_HEX.slice(1))).toThrow('a session cal is not 40 lower-case hex characters');
    expect(() => sharedUserOf(FORTY_HEX.toUpperCase())).toThrow('a session cal is not 40 lower-case hex characters');
  });
});

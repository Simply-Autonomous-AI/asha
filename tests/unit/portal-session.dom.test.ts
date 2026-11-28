// The page's credential and user ID (src/portal/session.ts; docs/plans/archive/portal.md R1, R13), against a fake window: read
// once from the fragment `asha --portal` opens (`#c=<credential>&u=<user ID>`), the fragment removed from the address
// whatever it holds, and kept in the tab's session storage, so a reload finds them there; a credential that is not 64
// lowercase hex characters never kept or returned; a user ID that breaks the rule dropped, and one kept before removed;
// no fragment and nothing stored is no session.

import { describe, expect, it, vi } from 'vitest';

import { takeSession } from '../../src/portal/session.js';

/** A credential's bytes: 64 hex characters. */
const BYTES = 32;
const CREDENTIAL = 'ab'.repeat(BYTES);
const OTHER_CREDENTIAL = 'cd'.repeat(BYTES);

/** A tab: its address, its history's replaceState (a mock), and its session storage over a Map. */
function tab(hash: string, stored: Readonly<Record<string, string>> = {}) {
  const items = new Map(Object.entries(stored));
  const replaceState = vi.fn<(data: unknown, unused: string, url: string) => void>();
  const win = {
    location: { hash, pathname: '/portal/', search: '?x=1' },
    history: { replaceState },
    sessionStorage: {
      getItem: (key: string): string | null => items.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        items.set(key, value);
      },
      removeItem: (key: string): void => {
        items.delete(key);
      },
    },
  };
  return { win: win as unknown as Window, items, replaceState };
}

describe('takeSession: from the fragment', () => {
  it('a valid credential and user: both returned and kept in the tab, the fragment removed from the address', () => {
    const t = tab(`#c=${CREDENTIAL}&u=andrew`);
    expect(takeSession(t.win)).toEqual({ credential: CREDENTIAL, user: 'andrew' });
    expect([Object.fromEntries(t.items), t.replaceState.mock.calls]).toEqual([
      { 'asha.credential': CREDENTIAL, 'asha.user': 'andrew' },
      [[null, '', '/portal/?x=1']],
    ]);
  });

  it('a valid credential and no user: the credential alone, a user kept before removed', () => {
    const t = tab(`#c=${CREDENTIAL}`, { 'asha.credential': OTHER_CREDENTIAL, 'asha.user': 'earlier' });
    expect(takeSession(t.win)).toEqual({ credential: CREDENTIAL, user: undefined });
    expect(Object.fromEntries(t.items)).toEqual({ 'asha.credential': CREDENTIAL });
  });

  it('a valid credential and a user ID that breaks the rule: the user dropped, a user kept before removed', () => {
    const t = tab(`#c=${CREDENTIAL}&u=Bad%20User`, { 'asha.user': 'earlier' });
    expect(takeSession(t.win)).toEqual({ credential: CREDENTIAL, user: undefined });
    expect(Object.fromEntries(t.items)).toEqual({ 'asha.credential': CREDENTIAL });
  });

  it.each([
    ['not hex', `#c=${'zz'.repeat(BYTES)}&u=andrew`],
    ['uppercase hex', `#c=${CREDENTIAL.toUpperCase()}&u=andrew`],
    ['63 characters', `#c=${CREDENTIAL.slice(1)}&u=andrew`],
    ['65 characters', `#c=${CREDENTIAL}a&u=andrew`],
    ['no credential', '#u=andrew'],
  ])('a credential that is %s: nothing kept, the tab’s own session returned, the fragment still removed', (_, hash) => {
    const t = tab(hash, { 'asha.credential': OTHER_CREDENTIAL, 'asha.user': 'earlier' });
    expect(takeSession(t.win)).toEqual({ credential: OTHER_CREDENTIAL, user: 'earlier' });
    expect([Object.fromEntries(t.items), t.replaceState.mock.calls]).toEqual([
      { 'asha.credential': OTHER_CREDENTIAL, 'asha.user': 'earlier' },
      [[null, '', '/portal/?x=1']],
    ]);
  });

  it('an invalid credential and nothing stored: no session', () => {
    const t = tab('#c=nope&u=andrew');
    expect([takeSession(t.win), t.items.size]).toEqual([undefined, 0]);
  });
});

describe('takeSession: from the tab’s storage (a reload)', () => {
  it.each([[''], ['#']])('with the fragment %j: the stored credential and user, the address left alone', (hash) => {
    const t = tab(hash, { 'asha.credential': CREDENTIAL, 'asha.user': 'andrew' });
    expect([takeSession(t.win), t.replaceState.mock.calls]).toEqual([{ credential: CREDENTIAL, user: 'andrew' }, []]);
  });

  it('a stored credential and no stored user: the user undefined', () => {
    expect(takeSession(tab('', { 'asha.credential': CREDENTIAL }).win)).toEqual({
      credential: CREDENTIAL,
      user: undefined,
    });
  });

  it('nothing stored: no session', () => {
    expect(takeSession(tab('').win)).toBeUndefined();
  });

  it('a stored credential that is not 64 lowercase hex characters: no session', () => {
    expect(takeSession(tab('', { 'asha.credential': 'nope', 'asha.user': 'andrew' }).win)).toBeUndefined();
  });
});

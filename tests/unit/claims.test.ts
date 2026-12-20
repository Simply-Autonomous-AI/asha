// What the teams launched onto a channel gave it, by launch (docs/plans/archive/film-crew.md R32, R29a; the short review of
// 80e54c15, R1-DESIGN-001): a failed launch gives back its own claim and nothing a later launch relies on.

import { describe, expect, it } from 'vitest';

import { ChannelClaims } from '../../src/daemon/agents/claims.js';

const main = { name: 'main' };
const lab = { name: 'lab' };

describe('ChannelClaims', () => {
  it('a channel with no claim has none; the first claim is the only one, a second is not, and the channel’s is the first', () => {
    const claims = new ChannelClaims<{ name: string }, object, string>();
    const [one, two] = [{}, {}];
    expect(claims.of(main)).toBeUndefined();
    expect(claims.claim(main, one, 'crew')).toBe(true);
    expect(claims.claim(main, two, 'other')).toBe(false);
    expect([claims.of(main), claims.of(lab)]).toEqual(['crew', undefined]);
  });

  it('a failed first launch gives back its own claim: the channel’s is then the second launch’s, and the channel has none only once the last is given back', () => {
    const claims = new ChannelClaims<{ name: string }, object, string>();
    const [one, two] = [{}, {}];
    claims.claim(main, one, 'crew');
    claims.claim(main, two, 'crew again');
    expect(claims.release(main, one)).toBe(false);
    expect(claims.of(main)).toBe('crew again');
    expect(claims.release(main, two)).toBe(true);
    expect(claims.of(main)).toBeUndefined();
    // From nothing again: the next claim is the channel's only one.
    expect(claims.claim(main, one, 'crew')).toBe(true);
  });

  it('a failed second launch leaves the first’s; a launch that claimed nothing gives nothing back, on a channel with claims and on one with none', () => {
    const claims = new ChannelClaims<{ name: string }, object, string>();
    const [one, two, none] = [{}, {}, {}];
    claims.claim(main, one, 'crew');
    claims.claim(main, two, 'other');
    expect(claims.release(main, two)).toBe(false);
    expect(claims.of(main)).toBe('crew');
    expect([claims.release(main, none), claims.release(lab, none)]).toEqual([false, false]);
    expect(claims.of(main)).toBe('crew');
  });

  it('a launch that claims twice holds one claim, its latest', () => {
    const claims = new ChannelClaims<{ name: string }, object, string>();
    const one = {};
    expect([claims.claim(main, one, 'a'), claims.claim(main, one, 'b')]).toEqual([true, true]);
    expect(claims.of(main)).toBe('b');
    expect(claims.release(main, one)).toBe(true);
  });

  it('forget removes every claim of the channels it matches and of no other', () => {
    const claims = new ChannelClaims<{ name: string }, object, string>();
    const [one, two, three] = [{}, {}, {}];
    claims.claim(main, one, 'crew');
    claims.claim(main, two, 'crew');
    claims.claim(lab, three, 'lab crew');
    claims.forget((channel) => channel.name === 'main');
    expect([claims.of(main), claims.of(lab)]).toEqual([undefined, 'lab crew']);
    // Given back after the stop: nothing is there to give.
    expect(claims.release(main, one)).toBe(false);
  });
});

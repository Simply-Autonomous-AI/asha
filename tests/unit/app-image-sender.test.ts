// Who sent a request and when (docs/plans/archive/applications.md, Version 1, R89, A62): sender.ts's words for the page's own
// user from this page and from elsewhere, an invited person and another user; the time as a reader's wall clock reads
// it at three offsets; and the kit's reducer keeping a request another user sent, with that user's id. And the marks
// the low-text round draws in the words' place (docs/plans/archive/low-text-round.md R2 (a), R6 (a), A6): the time of day
// alone, which of four cases a sender is, and the avatar's one character.

import { describe, expect, it } from 'vitest';

import { PERSON, initialModel, reduce, type ActivityModel } from '../../src/app-kit/activity.js';
import type { MessageEvent, RunEvent } from '../../src/app-kit/contract.js';
import {
  clockWords,
  initialOf,
  senderWords,
  timeWords,
  whoOf,
  whoWords,
} from '../../modules/app_image_generation/src/sender.js';
import { RUN_UP, USER } from '../fixtures/apps/generation.js';

const INVITED = 'c0123456789abcdef0123456789abcde';

describe('who sent a request (R89)', () => {
  it('names the page’s own user from this page and from elsewhere, an invited person, and another user', () => {
    expect([
      whoWords({ user: USER }, USER, true),
      whoWords({ user: USER }, USER, false),
      whoWords({ user: INVITED }, USER, false),
      whoWords({ user: 'user-2' }, USER, false),
      whoWords({ user: 'c123' }, USER, false),
    ]).toEqual([
      'Sent by you, from this page',
      'Sent as you, from another page or an earlier visit',
      'Sent by an invited person',
      'Sent by user user-2',
      'Sent by user c123',
    ]);
  });

  it('says the time as the reader’s clock reads it: Central, UTC and India, across midnight and noon', () => {
    const at = '2026-12-05T04:40:00.000Z';
    expect([timeWords(at, -360), timeWords(at, 0), timeWords(at, 330)]).toEqual([
      'Dec 4, 10:40 PM',
      'Dec 5, 4:40 AM',
      'Dec 5, 10:10 AM',
    ]);
    expect([timeWords('2026-01-01T00:05:00Z', 0), timeWords('2026-07-09T12:00:00Z', 0)]).toEqual([
      'Jan 1, 12:05 AM',
      'Jul 9, 12:00 PM',
    ]);
    expect(timeWords('not a time', 0)).toBe('');
  });

  it('joins the two, and ends with a full stop when the time cannot be read', () => {
    expect(senderWords({ user: INVITED, at: '2026-12-05T04:40:00.000Z' }, USER, false, -360)).toBe(
      'Sent by an invited person · Dec 4, 10:40 PM',
    );
    expect(senderWords({ user: USER, at: '' }, USER, true, 0)).toBe('Sent by you, from this page.');
  });
});

describe('the time pill and the avatar (low-text-round R2 (a), R6 (a))', () => {
  it('says the time of day alone, at three offsets across midnight and noon, and nothing for an unreadable time', () => {
    expect([
      clockWords('2026-12-04T06:00:00.000Z', -360),
      clockWords('2026-12-04T05:59:00.000Z', -360),
      clockWords('2026-12-04T06:35:00.000Z', 330),
      clockWords('not a time', 0),
    ]).toEqual(['12:00 AM', '11:59 PM', '12:05 PM', '']);
    // The owner's example, and a single-digit hour with two-digit minutes.
    expect([clockWords('2026-12-03T21:00:00.000Z', -360), clockWords('2026-12-03T09:05:00.000Z', 0)]).toEqual([
      '3:00 PM',
      '9:05 AM',
    ]);
  });

  it('tells the four senders apart: here, elsewhere, invited, other', () => {
    expect([
      whoOf({ user: USER }, USER, true),
      whoOf({ user: USER }, USER, false),
      whoOf({ user: INVITED }, USER, false),
      whoOf({ user: 'user-2' }, USER, false),
      // An id the relay did not make is another user's, and one's own id is one's own whatever its form.
      whoOf({ user: 'c123' }, USER, false),
      whoOf({ user: INVITED }, INVITED, true),
    ]).toEqual(['here', 'elsewhere', 'invited', 'other', 'other', 'here']);
  });

  it('gives the avatar the id’s first character in upper case, a whole grapheme, and none for an invited person', () => {
    expect([
      initialOf('here', 'sam'),
      initialOf('elsewhere', 'sam'),
      initialOf('other', 'user-2'),
      initialOf('invited', INVITED),
      // A woman artist: two emoji joined by a zero-width joiner, one character to a reader.
      initialOf('other', '\u{1F469}\u200D\u{1F3A8} ana'),
      initialOf('other', 'élan'),
      initialOf('other', ''),
    ]).toEqual(['S', 'S', 'U', '', '\u{1F469}\u200D\u{1F3A8}', 'É', '']);
  });

  // The website names the server's owner `@owner` (the tab never learns the stored id): the avatar read "@" in the
  // browser (low-text-round A10). The `@` marks a name the host gave; the letter is the name's own.
  it('reads past the @ of a name the host gave: the website’s @owner is O, a bare @ nothing', () => {
    expect([
      initialOf('here', '@owner'),
      initialOf('elsewhere', '@owner'),
      initialOf('other', '@@sam'),
      initialOf('other', '@'),
      initialOf('other', 'a@b'),
      initialOf('invited', '@owner'),
    ]).toEqual(['O', 'O', 'S', '', 'A', '']);
  });
});

describe('a request another user sent (R89)', () => {
  const message = (id: string, from: string, to: string, text: string, kind = 'input'): MessageEvent => ({
    type: 'message',
    id,
    from,
    to,
    kind,
    text,
    at: '2026-12-05T04:40:00.000Z',
    conversation: 'c-9',
    user: INVITED,
    asks: false,
    files: [],
    history: true,
  });
  const fold = (events: readonly RunEvent[]): ActivityModel =>
    events.reduce((model, event) => reduce(model, event), initialModel(RUN_UP, USER));

  it('is a request with its user, drawn as the person’s, and done by the reply to that user', () => {
    const asked = fold([message('c-9', INVITED, 'director-1', 'make the boat bright yellow')]);
    expect(asked.requests.map((r) => [r.conversation, r.user, r.text, r.state])).toEqual([
      ['c-9', INVITED, 'make the boat bright yellow', 'waiting'],
    ]);
    expect(asked.links.map((l) => [l.from, l.to])).toEqual([[PERSON, 'director']]);
    const replied = fold([
      message('c-9', INVITED, 'director-1', 'make the boat bright yellow'),
      message('m-2', 'director-1', INVITED, 'Done.', 'output'),
    ]);
    expect(replied.requests.map((r) => [r.user, r.state, r.reply?.id])).toEqual([[INVITED, 'done', 'm-2']]);
  });

  it('keeps the page’s own request under its own user', () => {
    const own = fold([{ ...message('c-1', USER, 'director-1', 'a blue mug'), conversation: 'c-1', user: USER }]);
    expect(own.requests.map((r) => [r.conversation, r.user])).toEqual([['c-1', USER]]);
  });
});

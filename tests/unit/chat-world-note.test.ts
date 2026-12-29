// The note Chat's loop puts after the person's newest words (images/chat/src/answer.ts, `sentNote`), as the integration
// worlds read it (tests/helpers/chat-world.ts, `withoutSentNote`, which `lastUserText` uses): the person's words come back
// only when the note is exactly `sentNote`'s, in the zone the daemon gives its agents, for a minute at or before the
// request and no more than the window before it.

import { describe, expect, it } from 'vitest';

import { sentNote } from '../../images/chat/src/answer.js';
import { AGENT_ZONE, PAGE_ZONE, withoutSentNote } from '../helpers/chat-world.js';

const MINUTE = 60_000;
/** A request that came 42 s into a minute. */
const CAME = Date.UTC(2026, 11, 19, 23, 56, 42);
const turn = (words: string, at: number, zone = AGENT_ZONE): string => `${words}\n\n${sentNote(new Date(at), zone)}`;

describe('withoutSentNote', () => {
  it('gives the person’s words back when the note is sentNote’s for the minute of the request, or one of the 15 before it', () => {
    expect(withoutSentNote(turn('Say it in three letters.', CAME), CAME)).toBe('Say it in three letters.');
    expect(withoutSentNote(turn('Two\nlines', CAME - 3 * MINUTE), CAME)).toBe('Two\nlines');
    expect(withoutSentNote(turn('Held at a start.', CAME - 15 * MINUTE), CAME)).toBe('Held at a start.');
  });

  it('gives the words back when the note is the person’s, in the zone a test browser sends (chat-vera R3, R4)', () => {
    const persons = (words: string, at: number, zone = PAGE_ZONE): string =>
      `${words}\n\n${sentNote(new Date(at), AGENT_ZONE, zone)}`;
    expect(withoutSentNote(persons('From the page.', CAME), CAME)).toBe('From the page.');
    expect(withoutSentNote(persons('Held.', CAME - 15 * MINUTE), CAME)).toBe('Held.');
    // Another person's zone of another wall time, and a person's note past the window, are refused.
    const far = PAGE_ZONE === 'Pacific/Kiritimati' ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
    for (const content of [persons('Far.', CAME, far), persons('Too early.', CAME - 16 * MINUTE)]) {
      expect(() => withoutSentNote(content, CAME), content.slice(0, 20)).toThrow(/does not end with the loop's note/u);
    }
  });

  it('refuses a turn with no note, a note of another zone, of a later minute, of a minute past the window, or with words after it', () => {
    const other = AGENT_ZONE === 'UTC' ? 'Asia/Tokyo' : 'UTC';
    const refused = [
      'No note at all.',
      turn('Another zone.', CAME, other),
      turn('Later.', CAME + MINUTE),
      turn('Too early.', CAME - 16 * MINUTE),
      `${turn('Words after.', CAME)} more`,
      `Words.\n${sentNote(new Date(CAME), AGENT_ZONE)}`,
    ];
    for (const content of refused) {
      expect(() => withoutSentNote(content, CAME), content.slice(0, 20)).toThrow(/does not end with the loop's note/u);
    }
  });
});

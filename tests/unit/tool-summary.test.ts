// A module tool call's arguments in a few words (src/daemon/modules/tool-summary.ts; docs/plans/archive/portal-agent-activity.md
// R4): each rule by an exact string — the order sent, a string bare or quoted, cut at 80 characters, whitespace and
// control characters made one space, numbers, booleans and null as JSON, arrays and objects by their shape, secret
// keys hidden, and the whole cut to 200 characters at an argument's end.

import { describe, expect, it } from 'vitest';

import { redact } from '../../src/daemon/modules/redact.js';
import { argumentSummary as summaryWith, SUMMARY_STRING_MAX } from '../../src/daemon/modules/tool-summary.js';
import { TOOL_SUMMARY_MAX } from '../../src/shared/protocol.js';

/** The summary with no secret held: every rule below but R192's, which has its own case. */
const argumentSummary = (args: Readonly<Record<string, unknown>>): string =>
  summaryWith(args, (text) => redact(text, []));

describe('argumentSummary (portal-agent-activity R4)', () => {
  it('says each argument as `<key> <value>`, in the order sent: a one-word string bare, others in JSON quotes', () => {
    expect(argumentSummary({ prompt: 'a red fox in the snow', aspect: 'square', path: '/channel/a.png' })).toBe(
      'prompt "a red fox in the snow", aspect square, path /channel/a.png',
    );
    expect(argumentSummary({ quote: 'say "hi"', empty: '' })).toBe('quote "say \\"hi\\"", empty ""');
    expect(argumentSummary({})).toBe('');
  });

  it('makes every run of whitespace or control characters one space, trimmed, then cuts a string to 80 with …', () => {
    expect(SUMMARY_STRING_MAX).toBe(80);
    expect(argumentSummary({ text: '  two\n\nlines\tand\u0000a nul  ' })).toBe('text "two lines and a nul"');
    const long = 'x'.repeat(81);
    expect(argumentSummary({ word: 'x'.repeat(80) })).toBe(`word ${'x'.repeat(80)}`);
    // A cut string ends in …, which no bare string holds: it is quoted.
    expect(argumentSummary({ word: long })).toBe(`word "${'x'.repeat(79)}…"`);
  });

  it('says a number, a boolean and null as JSON, an array by its length and an object by its shape', () => {
    expect(
      argumentSummary({ steps: 4, scale: 1.5, seed: -3, fast: true, tag: null, ids: [1, 2, 3], opts: { a: 1 } }),
    ).toBe('steps 4, scale 1.5, seed -3, fast true, tag null, ids [3 items], opts {…}');
  });

  it('hides the value of a key naming a secret, whatever its case, and not a key that only resembles one', () => {
    expect(
      argumentSummary({
        api_key: 's1',
        apiKey: 's2',
        'API-KEY': 's3',
        github_token: 's4',
        Password: 's5',
        passwd: 's6',
      }),
    ).toBe(
      'api_key (hidden), apiKey (hidden), API-KEY (hidden), github_token (hidden), Password (hidden), passwd (hidden)',
    );
    expect(
      argumentSummary({ client_secret: 's7', credentials: 's8', AUTH_HEADER: 's9', keyword: 'fox', prompt: 'fox' }),
    ).toBe('client_secret (hidden), credentials (hidden), AUTH_HEADER (hidden), keyword fox, prompt fox');
  });

  it('cuts the whole to 200 characters at the end of an argument, then …; a key to 32 characters', () => {
    expect(TOOL_SUMMARY_MAX).toBe(200);
    const args = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${String(i)}`, 'abcdefgh']));
    const summary = argumentSummary(args);
    // Each argument is `kN abcdefgh` (11 or 12 characters): fourteen of them and `, …` fit in 200, fifteen do not.
    const fourteen = Array.from({ length: 14 }, (_, i) => `k${String(i)} abcdefgh`).join(', ');
    expect(summary).toBe(`${fourteen}, …`);
    expect(summary).toHaveLength(187);
    const wide = { ['k'.repeat(32)]: 'y'.repeat(80), [`${'z'.repeat(31)}2`]: 'y'.repeat(80), last: 'y'.repeat(80) };
    // Two of 113 characters do not fit with `, …`: the first alone, whole.
    expect(argumentSummary(wide)).toBe(`${'k'.repeat(32)} ${'y'.repeat(80)}, …`);
    expect(argumentSummary({ a: 'w'.repeat(80), b: 'w'.repeat(80), c: 'w'.repeat(80) })).toBe(
      `a ${'w'.repeat(80)}, b ${'w'.repeat(80)}, …`,
    );
    // A key is cut to 32 characters, its … included.
    expect(argumentSummary({ ['q'.repeat(40)]: 'v' })).toBe(`${'q'.repeat(31)}… v`);
  });

  it('gives each key and each string shown to the redaction whole, before it flattens, quotes or cuts them (chat part 2, T7; R192)', () => {
    const secret = 'line "one"\\\nline two';
    const redacted = (text: string) => redact(text, [secret]);
    expect(summaryWith({ q: secret, [secret]: 'v', [`x${secret}`]: secret, list: [secret] }, redacted)).toBe(
      'q "[redacted]", [redacted] v, x[redacted] "[redacted]", list [1 items]',
    );
    // A number, a boolean or null is given to it as the summary writes it: a secret of digits alone too (review 3).
    expect(summaryWith({ pin: 73519046, on: true }, (text) => redact(text, ['73519046']))).toBe(
      'pin [redacted], on true',
    );
    // A key that names a secret stays hidden by its name, its value never given to anything.
    expect(summaryWith({ api_key: secret }, redacted)).toBe('api_key (hidden)');
  });
});

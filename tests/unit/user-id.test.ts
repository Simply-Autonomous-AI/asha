// The user-ID rule and the login-name conversion (cli-interactive R16, A15; taken over from agent-persistence R15).

import { describe, expect, it } from 'vitest';

import { USER_ID_REASONS, loginNameToUserId, userIdProblem } from '../../src/shared/protocol.js';

describe('loginNameToUserId', () => {
  it.each([
    ['John.Smith', 'john-smith'],
    ['j_smith', 'j-smith'],
    ['zora', 'zora'],
    ['Olga', 'olga'],
    ['olga.k', 'olga-k'],
    ['o_k', 'o-k'],
    ['ÉMILE', 'Émile'],
    ['a..b', 'a--b'],
    ['a b', 'a b'],
    ['User.3', 'user-3'],
    ['j_smith_2', 'j-smith-2'],
    ['Asha', 'asha'],
    ['_admin', '-admin'],
    // R16's MUST NOT trim: leading and trailing whitespace kept, so ' olga' stays a refused ID, never 'olga'.
    [' olga ', ' olga '],
    ['\tOlga\n', '\tolga\n'],
    ['   ', '   '],
    // R16's MUST NOT truncate: kept whole past NAME_PATTERN's 32 characters.
    ['A'.repeat(40), 'a'.repeat(40)],
    ['J.'.repeat(20), 'j-'.repeat(20)],
  ])('converts %j to %j: ASCII lowercased, . and _ to -, nothing else', (name, converted) => {
    expect(loginNameToUserId(name)).toBe(converted);
  });
});

describe('userIdProblem: one fixed reason per rule, in order', () => {
  it('states the five reasons exactly', () => {
    expect(USER_ID_REASONS).toEqual({
      pattern: 'a user ID is 1 to 32 characters: a lowercase letter, then lowercase letters, digits or hyphens',
      issued: 'user-<n> is the form the harness issues',
      number: 'only an issued ID (user-<n>) may end in -<number>',
      harness: '"asha" is the harness\'s own name',
      range: 'the number in user-<n> is at most 9007199254740991',
    });
  });

  // Rule (1) first: 'Bob-2' would break rule (3) and a 33-character user-<n> rule (2), but the pattern is checked
  // before either. An ASCII capital and a leading digit break the pattern's first character as 'Émile' does.
  it.each([
    ['-admin', 'pattern'],
    ['Émile', 'pattern'],
    ['Alice', 'pattern'],
    ['2bob', 'pattern'],
    ['a'.repeat(33), 'pattern'],
    ['a b', 'pattern'],
    ['', 'pattern'],
    ['Bob-2', 'pattern'],
    [`user-${'1'.repeat(28)}`, 'pattern'],
    ['user-3', 'issued'],
    ['bob-2', 'number'],
    ['j-smith-2', 'number'],
    ['user-0', 'number'],
    ['user-01', 'number'],
    ['asha', 'harness'],
  ] as const)('the default %j breaks rule %s', (id, rule) => {
    expect(userIdProblem(id, { isDefault: true })).toBe(USER_ID_REASONS[rule]);
  });

  it.each(['a', 'olga', 'john-smith', 'a'.repeat(32), 'a1-b'])('accepts %j', (id) => {
    expect(userIdProblem(id, { isDefault: true })).toBeUndefined();
    expect(userIdProblem(id, { isDefault: false })).toBeUndefined();
  });

  // Rule (1) before rule (3), and before rule (5): 'user-' and 28 digits is 33 characters, and its number is past
  // Number.MAX_SAFE_INTEGER, but the pattern is what it breaks first.
  it.each([
    ['Bob-2', 'pattern'],
    [`user-${'1'.repeat(28)}`, 'pattern'],
  ] as const)('the typed %j breaks rule %s', (id, rule) => {
    expect(userIdProblem(id, { isDefault: false })).toBe(USER_ID_REASONS[rule]);
  });

  it('a typed user-<n> is allowed: rule (2) is for the default only', () => {
    expect(userIdProblem('user-3', { isDefault: false })).toBeUndefined();
    expect(userIdProblem('user-0', { isDefault: false })).toBe(USER_ID_REASONS.number);
  });

  // Rule (5), s1 review R1-DESIGN-026: an issued ID's number is a safe integer. Past Number.MAX_SAFE_INTEGER, Number()
  // rounds (user-9007199254740993 reads as 2^53), and the ledger recording it could issue no new number, nor load.
  it.each(['user-9007199254740992', 'user-9007199254740993', `user-${'9'.repeat(27)}`])(
    'refuses the typed %j: rule (5), its number past Number.MAX_SAFE_INTEGER',
    (id) => {
      expect(userIdProblem(id, { isDefault: false })).toBe('the number in user-<n> is at most 9007199254740991');
    },
  );

  it('accepts the largest safe number typed, user-9007199254740991; a default past it breaks rule (2) first', () => {
    expect(userIdProblem('user-9007199254740991', { isDefault: false })).toBeUndefined();
    expect(userIdProblem('user-9007199254740993', { isDefault: true })).toBe(USER_ID_REASONS.issued);
  });
});

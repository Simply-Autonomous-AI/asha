// The notes routes' body checks (docs/plans/archive/team-notes.md R6 step 1; A5's shape half): writeShape and readShape in
// src/shared/notes.ts, each refusal's exact `<field>: <rule>` for a body that is not a closed object of the route's
// fields or holds a field of the wrong type, and the values they pass on. The values' own rules are noteValueProblem's,
// driven through the routes in team-notes-route.test.ts.

import { describe, expect, it } from 'vitest';

import { TEAM_NOTE_SCOPES, readShape, writeShape } from '../../src/shared/notes.js';

const WRITE = { conversation: 'c1', kind: 'pref', key: 'style', text: 'photoreal' };
const READ = { conversation: 'c1', kinds: ['pref'] };

describe('writeShape (team-notes R6)', () => {
  it.each([
    ['a body that is an array', [], 'body: a JSON object of conversation, kind, key, text, evidence'],
    ['a body that is null', null, 'body: a JSON object of conversation, kind, key, text, evidence'],
    ['a body that is a string', 'x', 'body: a JSON object of conversation, kind, key, text, evidence'],
    [
      'an author field',
      { ...WRITE, author: 'a' },
      'author: not a field of a notes write; its fields: conversation, kind, key, text, evidence',
    ],
    ['an empty conversation', { ...WRITE, conversation: '' }, 'conversation: a non-empty string'],
    ['a conversation that is a number', { ...WRITE, conversation: 1 }, 'conversation: a non-empty string'],
    ['a kind that is a number', { ...WRITE, kind: 1 }, 'kind: a string'],
    [
      'a key that is a list',
      { ...WRITE, key: ['k'] },
      'key: 1 to 120 lowercase letters, digits and . _ : + -, starting with a letter or digit',
    ],
    ['a text that is null', { ...WRITE, text: null }, 'text: 1 to 300 characters on one line'],
    [
      'evidence that is a string',
      { ...WRITE, evidence: 'b7' },
      'evidence: a list of 0 to 8 distinct strings, each 1 to 120 letters, digits and . _ : + -, starting with a letter or digit',
    ],
    [
      'evidence holding a number',
      { ...WRITE, evidence: ['b7', 2] },
      'evidence: a list of 0 to 8 distinct strings, each 1 to 120 letters, digits and . _ : + -, starting with a letter or digit',
    ],
  ])('%s is refused with its exact detail', (_, body, detail) => {
    expect(writeShape(body)).toEqual({ ok: false, detail });
  });

  it('passes a well-formed body on, evidence only when given', () => {
    expect(writeShape(WRITE)).toEqual({ ok: true, value: WRITE });
    expect(writeShape({ ...WRITE, evidence: ['b7'] })).toEqual({ ok: true, value: { ...WRITE, evidence: ['b7'] } });
  });
});

describe('readShape (team-notes R6, R10)', () => {
  it.each([
    ['a body that is an array', [], 'body: a JSON object of conversation, kinds, keys, scopes, limit'],
    [
      'a team field',
      { ...READ, team: 't1' },
      'team: not a field of a notes read; its fields: conversation, kinds, keys, scopes, limit',
    ],
    ['no conversation', { kinds: ['pref'] }, 'conversation: a non-empty string'],
    ['an empty conversation', { ...READ, conversation: '' }, 'conversation: a non-empty string'],
    ['a conversation that is a number', { ...READ, conversation: 7 }, 'conversation: a non-empty string'],
    ['no kinds', { conversation: 'c1' }, 'kinds: a list of 1 to 16 distinct kinds'],
    ['a kind twice', { ...READ, kinds: ['pref', 'pref'] }, 'kinds: a list of 1 to 16 distinct kinds'],
    [
      'a scope not offered',
      { ...READ, scopes: ['team'] },
      'scopes: a non-empty list of distinct scopes from server, user',
    ],
    ['a limit of 0', { ...READ, limit: 0 }, 'limit: a whole number from 1 to 50'],
    ['a limit of 51', { ...READ, limit: 51 }, 'limit: a whole number from 1 to 50'],
    ['a limit that is a string', { ...READ, limit: '5' }, 'limit: a whole number from 1 to 50'],
  ])('%s is refused with its exact detail', (_, body, detail) => {
    expect(readShape(body, TEAM_NOTE_SCOPES)).toEqual({ ok: false, detail });
  });

  it('fills the offered scopes and the limit 20 when absent; keys only when given', () => {
    expect(readShape(READ, TEAM_NOTE_SCOPES)).toEqual({
      ok: true,
      value: { conversation: 'c1', kinds: ['pref'], scopes: ['server', 'user'], limit: 20 },
    });
    expect(readShape({ ...READ, keys: ['style'], scopes: ['user'], limit: 50 }, TEAM_NOTE_SCOPES)).toEqual({
      ok: true,
      value: { conversation: 'c1', kinds: ['pref'], keys: ['style'], scopes: ['user'], limit: 50 },
    });
  });
});

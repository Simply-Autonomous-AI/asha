// A team's spaces (docs/plans/archive/model-training-team.md R29, A32's parser half): `team.json` may declare 1 to 4 spaces
// {name, members, bytes, entries}, each private to the members it names. The mounts, the `space:` path argument and the
// save and restore are not here: they are step 7's later pieces.

import { describe, expect, it } from 'vitest';

import { TeamDefinitionError, parseTeam } from '../../src/daemon/definitions/teams.js';
import { FILM_ALLOWANCE } from '../helpers/allowance.js';

const FOLDER = 'model_training';
const MEMBERS = ['director', 'data-curator', 'data-reviewer', 'eval-writer', 'eval-reviewer', 'intake'].map((name) => ({
  name,
  recipe: `${name}.json`,
}));

/** This pack's four spaces as R29 gives them. */
const PACK_SPACES = [
  { name: 'train', members: ['director', 'data-curator', 'data-reviewer'], bytes: 4_294_967_296, entries: 10_000 },
  { name: 'eval', members: ['director', 'eval-writer', 'eval-reviewer'], bytes: 4_294_967_296, entries: 2_000 },
  { name: 'measure', members: ['director'], bytes: 17_179_869_184, entries: 4_000 },
  { name: 'intake', members: ['director', 'intake'], bytes: 268_435_456, entries: 2_000 },
];

function team(spaces: unknown): unknown {
  return { id: FOLDER, description: 'd', entry: 'director', members: MEMBERS, spaces };
}

function refused(spaces: unknown, rule: string): void {
  expect(() => parseTeam(team(spaces), 'team.json', FOLDER)).toThrow(new TeamDefinitionError('team.json', null, rule));
}

const SHAPE = 'spaces must be a list of 1 to 4 objects {"name", "members", "bytes", "entries"}';

describe('parseTeam: spaces (model-training-team R29, A32)', () => {
  it("parses this pack's four spaces as R29 gives them", () => {
    expect(parseTeam(team(PACK_SPACES), 'team.json', FOLDER).spaces).toEqual(PACK_SPACES);
  });

  it('gives [] when a team declares none', () => {
    const raw = { id: FOLDER, description: 'd', entry: 'director', members: MEMBERS };
    expect(parseTeam(raw, 'team.json', FOLDER).spaces).toEqual([]);
  });

  it('refuses five spaces, none and a non-list, naming the field', () => {
    const five = [...PACK_SPACES, { name: 'extra', members: ['director'], bytes: 1, entries: 1 }];
    refused(five, SHAPE);
    refused([], SHAPE);
    refused({ train: PACK_SPACES[0] }, SHAPE);
  });

  it('refuses a space that is not an object, an unknown field and a missing one', () => {
    refused(['train'], 'spaces[0] must be an object {"name", "members", "bytes", "entries"}');
    refused([{ ...PACK_SPACES[0], mode: 'rw' }], 'spaces[0]: unknown field mode');
    refused([{ name: 'train', members: ['director'], bytes: 1 }], 'spaces[0]: missing field entries');
  });

  it('refuses a space named Eval, a name of 17 characters and a name used twice', () => {
    const rule = 'spaces[0].name must match /^[a-z][a-z0-9-]{0,15}$/';
    refused([{ ...PACK_SPACES[1], name: 'Eval' }], rule);
    refused([{ ...PACK_SPACES[1], name: 'a'.repeat(17) }], rule);
    expect(parseTeam(team([{ ...PACK_SPACES[1], name: 'a'.repeat(16) }]), 'team.json', FOLDER).spaces[0]?.name).toBe(
      'a'.repeat(16),
    );
    refused([PACK_SPACES[0], { ...PACK_SPACES[1], name: 'train' }], 'spaces[1].name "train" is used by two spaces');
  });

  it('refuses a member named in a space who is not in the team, none, nine and one named twice', () => {
    refused(
      [{ ...PACK_SPACES[0], members: ['director', 'stranger'] }],
      'spaces[0].members names "stranger", who is not a member of the team',
    );
    const rule = "spaces[0].members must be a list of 1 to 8 of the team's member names, none twice";
    refused([{ ...PACK_SPACES[0], members: [] }], rule);
    refused([{ ...PACK_SPACES[0], members: Array.from({ length: 9 }, () => 'director') }], rule);
    refused([{ ...PACK_SPACES[0], members: ['director', 'director'] }], rule);
    refused([{ ...PACK_SPACES[0], members: 'director' }], rule);
  });

  it('refuses bytes 0, entries above 1,000,000,000,000 and a fraction, and accepts both bounds', () => {
    refused([{ ...PACK_SPACES[0], bytes: 0 }], 'spaces[0].bytes must be a whole number from 1 to 1000000000000');
    refused(
      [{ ...PACK_SPACES[0], entries: 1_000_000_000_001 }],
      'spaces[0].entries must be a whole number from 1 to 1000000000000',
    );
    refused([{ ...PACK_SPACES[0], bytes: 1.5 }], 'spaces[0].bytes must be a whole number from 1 to 1000000000000');
    refused([{ ...PACK_SPACES[0], bytes: '1' }], 'spaces[0].bytes must be a whole number from 1 to 1000000000000');
    const bounds = { ...PACK_SPACES[0], bytes: 1, entries: 1_000_000_000_000 };
    expect(parseTeam(team([bounds]), 'team.json', FOLDER).spaces).toEqual([bounds]);
  });
});

describe('parseTeam: dataFolder (model-training-team R21, Answered 34)', () => {
  const base = { id: FOLDER, description: 'd', entry: 'director', members: MEMBERS };

  it('gives dataFolder: true when team.json says it, and leaves it out when absent', () => {
    expect(parseTeam({ ...base, dataFolder: true }, 'team.json', FOLDER).dataFolder).toBe(true);
    expect('dataFolder' in parseTeam(base, 'team.json', FOLDER)).toBe(false);
  });

  it.each([false, 'true', 1])('refuses dataFolder %j, naming the field', (value) => {
    expect(() => parseTeam({ ...base, dataFolder: value }, 'team.json', FOLDER)).toThrow(
      new TeamDefinitionError('team.json', null, `dataFolder must be true when given, not ${JSON.stringify(value)}`),
    );
  });
});

// docs/plans/archive/image-generation.md R40 (the short review of 2026-12-06, R1-DESIGN-001): a team may declare that its
// channel evicts its oldest files to make room; only "oldest", and never beside an allowance, which drops none.
describe('parseTeam: evict (image-generation R40)', () => {
  const base = { id: FOLDER, description: 'd', entry: 'director', members: MEMBERS };

  it('gives evict: "oldest" when team.json says it, and leaves it out when absent', () => {
    expect(parseTeam({ ...base, evict: 'oldest' }, 'team.json', FOLDER).evict).toBe('oldest');
    expect('evict' in parseTeam(base, 'team.json', FOLDER)).toBe(false);
  });

  it.each([true, 'newest', '', null])('refuses evict %j, naming the field', (value) => {
    expect(() => parseTeam({ ...base, evict: value }, 'team.json', FOLDER)).toThrow(
      new TeamDefinitionError('team.json', null, `evict must be "oldest" when given, not ${JSON.stringify(value)}`),
    );
  });

  const REFUSED =
    'evict and an allowance that sizes the space are refused together: under such an allowance no returned file is dropped';
  const NONE = { posts: 0, bytes: 0, entries: 0, returned: 0 };

  it('refuses evict beside an allowance that sizes the space, under which no returned file is dropped (film-crew R32a)', () => {
    expect(() => parseTeam({ ...base, evict: 'oldest', allowance: FILM_ALLOWANCE }, 'team.json', FOLDER)).toThrow(
      new TeamDefinitionError('team.json', null, REFUSED),
    );
  });

  it.each([
    ['the base bytes', { base: { ...NONE, bytes: 1 }, units: { build: { ...NONE, posts: 41 } } }],
    ['a unit’s entries', { base: NONE, units: { build: { ...NONE, posts: 41, entries: 1 } } }],
    ['a unit’s returned files', { base: NONE, units: { build: { ...NONE, posts: 41, returned: 1 } } }],
    ['a unit’s largest file', { base: NONE, units: { build: { ...NONE, posts: 41, fileBytes: 1 } } }],
  ])('refuses evict beside an allowance that sizes the space by %s', (_what, allowance) => {
    expect(() => parseTeam({ ...base, evict: 'oldest', allowance }, 'team.json', FOLDER)).toThrow(
      new TeamDefinitionError('team.json', null, REFUSED),
    );
  });

  it('keeps evict beside an allowance of posts alone, every space figure 0 (the image team’s builds)', () => {
    const allowance = { base: NONE, units: { build: { ...NONE, posts: 41 } } };
    const team = parseTeam({ ...base, evict: 'oldest', allowance }, 'team.json', FOLDER);
    expect([team.evict, team.allowance]).toEqual(['oldest', allowance]);
  });
});

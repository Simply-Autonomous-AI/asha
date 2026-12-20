// The team file (docs/plans/archive/collaborating-agents.md R5, R11; A9): teams/<team>/
// holds team.json, every member's recipe and every document those recipes
// name; a file that breaks a rule fails naming the file, the member and the rule.

import { readdirSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DefinitionError,
  Definitions,
  TeamDefinitionError,
  UnknownTeam,
  loadTeam,
  parseTeam,
} from '../../src/daemon/definitions/index.js';
import { NAME_PATTERN } from '../../src/shared/protocol.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FILM_ALLOWANCE } from '../helpers/allowance.js';
import { shipsPublicly } from '../helpers/oss-tree.js';
import { teamEntries } from '../helpers/tree-tables.js';

// A read of this one path fails with this error, every other is real: no file on every system fails with EIO.
const readFault = vi.hoisted(() => ({ path: undefined as string | undefined, error: new Error('unset') }));
vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>();
  return {
    ...real,
    readFile: (...args: Parameters<typeof real.readFile>) =>
      typeof args[0] === 'string' && args[0] === readFault.path
        ? Promise.reject(readFault.error)
        : real.readFile(...args),
  };
});

const recipe = (id: string) => ({
  id,
  image: 'default-image',
  description: `The ${id}.`,
  prompt: `you are the ${id}.`,
  model: 'm-1',
  startupTimeoutMs: 1000,
  messageTimeoutMs: 2000,
  chat: { temperature: 0 },
  tools: [],
});

let root: string;
let teams: string;
let dir: string;
const file = () => join(dir, 'team.json');
const valid = () => ({
  id: 'duo',
  description: 'Two agents.',
  entry: 'lead',
  members: [
    { name: 'lead', recipe: 'lead.json' },
    { name: 'helper', recipe: 'helpers/helper.json' },
  ],
});
const write = (value: unknown) => writeFile(file(), typeof value === 'string' ? value : JSON.stringify(value));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'asha-root-'));
  teams = join(root, 'teams');
  dir = join(teams, 'duo');
  await mkdir(join(dir, 'helpers'), { recursive: true });
  await writeFile(join(dir, 'lead.json'), JSON.stringify(recipe('lead')));
  await writeFile(join(dir, 'helpers', 'helper.json'), JSON.stringify(recipe('helper')));
});

describe('loadTeam (R11)', () => {
  it('loads a valid team: its members in order, each with its name, its recipe file and the recipe parsed', async () => {
    await write(valid());
    const team = await loadTeam(teams, 'duo');
    expect(team).toEqual({
      id: 'duo',
      description: 'Two agents.',
      dir,
      file: file(),
      entry: 'lead',
      members: [
        // No topics given: none (patterns-phase-3 R20).
        {
          name: 'lead',
          topics: [],
          launchable: [],
          recipeFile: join(dir, 'lead.json'),
          recipe: {
            ...recipe('lead'),
            modelLadder: null,
            embeddingModel: null,
            documents: [],
            persist: [],
            modules: [],
            roots: [],
          },
        },
        {
          name: 'helper',
          topics: [],
          launchable: [],
          recipeFile: join(dir, 'helpers', 'helper.json'),
          recipe: {
            ...recipe('helper'),
            modelLadder: null,
            embeddingModel: null,
            documents: [],
            persist: [],
            modules: [],
            roots: [],
          },
        },
      ],
      persist: [],
      roots: [],
      // No spaces declared: none (model-training-team R29).
      spaces: [],
    });
  });

  it("a team's allowance reaches the loaded team (film-crew R32), and a team that declares none has no such field", async () => {
    await write({ ...valid(), allowance: FILM_ALLOWANCE });
    expect((await loadTeam(teams, 'duo')).allowance).toEqual(FILM_ALLOWANCE);
    await write(valid());
    expect('allowance' in (await loadTeam(teams, 'duo'))).toBe(false);
  });

  // docs/plans/archive/film-crew.md R1a: a team holds up to twenty members.
  it('exactly 20 members load, in their order (21 are refused, below)', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => ({
      name: `m${String.fromCharCode(97 + i)}`,
      recipe: 'lead.json',
    }));
    await write({ ...valid(), entry: 'ma', members: twenty });
    expect((await loadTeam(teams, 'duo')).members.map((m) => m.name)).toEqual(twenty.map((m) => m.name));
  });

  it('two members may run the same recipe', async () => {
    await write({
      ...valid(),
      entry: 'a',
      members: [
        { name: 'a', recipe: 'lead.json' },
        { name: 'b', recipe: 'lead.json' },
      ],
    });
    expect((await loadTeam(teams, 'duo')).members.map((m) => [m.name, m.recipe.id])).toEqual([
      ['a', 'lead'],
      ['b', 'lead'],
    ]);
  });

  const twentyOne = Array.from({ length: 21 }, (_, i) => ({
    name: `m${String.fromCharCode(97 + i)}`,
    recipe: 'lead.json',
  }));
  it.each([
    ['an extra key', { ...valid(), extra: 1 }, null, 'unknown field extra'],
    ['a missing description', { id: 'duo', members: valid().members }, null, 'missing field description'],
    ['an empty description', { ...valid(), description: ' ' }, null, 'description must be a non-empty string'],
    ['id not the folder name', { ...valid(), id: 'trio' }, null, 'id "trio" must equal its folder\'s name "duo"'],
    ['no members', { ...valid(), members: [] }, null, 'members must be a list of 1 to 20 members'],
    ['21 members', { ...valid(), members: twentyOne }, null, 'members must be a list of 1 to 20 members'],
    [
      'a member named user',
      { ...valid(), entry: 'user', members: [{ name: 'user', recipe: 'lead.json' }] },
      'user',
      'name must not be "user", "asha" or "everyone"',
    ],
    [
      'a member named asha',
      { ...valid(), entry: 'asha', members: [{ name: 'asha', recipe: 'lead.json' }] },
      'asha',
      'name must not be "user", "asha" or "everyone"',
    ],
    [
      'a member named everyone, the name of the whole channel (team-default-recipient R1)',
      { ...valid(), entry: 'everyone', members: [{ name: 'everyone', recipe: 'lead.json' }] },
      'everyone',
      'name must not be "user", "asha" or "everyone"',
    ],
    // team-default-recipient R1, A1: the entry is required and names a member or everyone.
    ['no entry', { id: 'duo', description: 'Two agents.', members: valid().members }, null, 'missing field entry'],
    [
      'an entry that names no member',
      { ...valid(), entry: 'ghost' },
      null,
      'entry must name one of its members or "everyone" ("lead", "helper", "everyone"), not "ghost"',
    ],
    [
      'an entry that names a member by its handle',
      { ...valid(), entry: 'lead-1' },
      null,
      'entry must name one of its members or "everyone" ("lead", "helper", "everyone"), not "lead-1"',
    ],
    [
      'an entry that is not a string',
      { ...valid(), entry: ['lead'] },
      null,
      'entry must name one of its members or "everyone" ("lead", "helper", "everyone"), not ["lead"]',
    ],
    [
      'a member named fact-1',
      { ...valid(), entry: 'fact-1', members: [{ name: 'fact-1', recipe: 'lead.json' }] },
      'fact-1',
      'name must not end in -<digits>: the channel adds the number',
    ],
    [
      'a member named Red',
      { ...valid(), members: [{ name: 'Red', recipe: 'lead.json' }] },
      'Red',
      'name must match /^[a-z][a-z0-9-]{0,31}$/',
    ],
    [
      'two members with one name',
      {
        ...valid(),
        entry: 'lead',
        members: [
          { name: 'lead', recipe: 'lead.json' },
          { name: 'lead', recipe: 'helpers/helper.json' },
        ],
      },
      'lead',
      'name is used by two members',
    ],
    [
      'a member with an extra key',
      { ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: 'lead.json', image: 'x' }] },
      'lead',
      'unknown field image',
    ],
    [
      'a recipe path outside the folder',
      { ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: '../elsewhere/lead.json' }] },
      'lead',
      "recipe must be a relative path to a .json recipe file inside the team's folder",
    ],
    [
      'an absolute recipe path',
      { ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: '/etc/lead.json' }] },
      'lead',
      "recipe must be a relative path to a .json recipe file inside the team's folder",
    ],
    [
      'a recipe that is not .json',
      { ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: 'lead.md' }] },
      'lead',
      "recipe must be a relative path to a .json recipe file inside the team's folder",
    ],
    [
      'a recipe that does not exist',
      { ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: 'gone.json' }] },
      'lead',
      'recipe "gone.json" does not exist in the team\'s folder',
    ],
  ])('refuses %s, naming the file, the member and the rule', async (_, value, member, rule) => {
    await write(value);
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect(error).toMatchObject({ file: file(), member, rule });
    const detail = member === null ? rule : `member "${member}": ${rule}`;
    expect((error as Error).message).toBe(`${file()}: ${detail}`);
  });

  it("refuses a recipe that links outside the team's folder", async () => {
    const outside = await mkdtemp(join(tmpdir(), 'asha-outside-'));
    await writeFile(join(outside, 'x.json'), JSON.stringify(recipe('x')));
    await symlink(join(outside, 'x.json'), join(dir, 'x.json'));
    await write({ ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: 'x.json' }] });
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as TeamDefinitionError).member).toBe('lead');
    expect((error as TeamDefinitionError).rule).toMatch(
      /^recipe "x\.json" resolves to .*x\.json, outside the team's folder$/,
    );
  });

  it('refuses a team.json that is not JSON, and one that is not an object', async () => {
    await write('{ not json');
    await expect(loadTeam(teams, 'duo')).rejects.toThrow(/team\.json: not valid JSON/);
    await write([1]);
    await expect(loadTeam(teams, 'duo')).rejects.toThrow(
      `${file()}: must be a JSON object {"id", "description", "members", "entry"}`,
    );
  });

  it('a member recipe that is not JSON fails naming the member, with the parse error as its cause', async () => {
    await writeFile(join(dir, 'lead.json'), '{ not json');
    await write(valid());
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as TeamDefinitionError).member).toBe('lead');
    expect((error as TeamDefinitionError).rule).toMatch(/^recipe "lead\.json" is not valid JSON: /);
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it('a member recipe that is a directory fails naming the member and EISDIR, with the read error as its cause', async () => {
    await rm(join(dir, 'lead.json'), { force: true });
    await mkdir(join(dir, 'lead.json'));
    await write(valid());
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as TeamDefinitionError).member).toBe('lead');
    expect((error as TeamDefinitionError).rule).toBe('recipe "lead.json" cannot be read (EISDIR)');
    expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe('EISDIR');
  });

  it("refuses a member recipe whose id is not its file's name", async () => {
    await writeFile(join(dir, 'lead.json'), JSON.stringify(recipe('boss')));
    await write(valid());
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as Error).message).toBe(
      `${file()}: member "lead": recipe "lead.json": id "boss" does not match its file name "lead"`,
    );
  });

  it('a member recipe that breaks the recipe schema fails naming the member, its recipe and the rule', async () => {
    await writeFile(join(dir, 'lead.json'), JSON.stringify({ ...recipe('lead'), prompt: '' }));
    await write(valid());
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as Error).message).toBe(
      `${file()}: member "lead": recipe "lead.json": prompt must be a non-empty string`,
    );
    expect((error as Error).cause).toBeInstanceOf(DefinitionError);
  });

  it.each(['nope', '../duo', 'Duo', ''])('an unknown team "%s": UnknownTeam', async (name) => {
    await write(valid());
    const error = await loadTeam(teams, name).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UnknownTeam);
    expect((error as Error).message).toBe(`no team named "${name}" (no teams/${name}/team.json)`);
  });

  it("Definitions reads teams from the repo's teams/ folder", async () => {
    await write(valid());
    expect((await new Definitions(root).team('duo')).members.map((m) => m.name)).toEqual(['lead', 'helper']);
  });
});

describe('the committed team folders (teams/)', () => {
  const REPO = join(import.meta.dirname, '..', '..');
  /**
   * The agent suite's fixtures broken on purpose (collaborating-agents A4), and how loading each fails. A team whose
   * problem is a document fails at launch, not here: suite-outside-document loads, and its launch fails.
   */
  const BROKEN: Readonly<Record<string, string>> = {
    'suite-missing-recipe': 'member "ghost": recipe "ghost.json" does not exist in the team\'s folder',
  };

  it("every committed team folder loads, its members' recipes parsed, except the ones broken on purpose", async () => {
    const names = readdirSync(join(REPO, 'teams'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort(byCodeUnit);
    expect(names).toEqual(
      expect.arrayContaining([
        'suite-duo',
        'suite-guided',
        'suite-memory-pair',
        'suite-missing-recipe',
        'suite-outside-document',
      ]),
    );
    const definitions = new Definitions(REPO);
    for (const name of names) {
      const loaded = await definitions.team(name).catch((e: unknown) => e);
      if (name in BROKEN) {
        expect(loaded, name).toBeInstanceOf(TeamDefinitionError);
        expect((loaded as Error).message, name).toContain(BROKEN[name]);
      } else {
        expect(loaded, `${name}: ${loaded instanceof Error ? loaded.message : ''}`).not.toBeInstanceOf(Error);
      }
    }
  });
});

// team-default-recipient R8, A2: every team in the tree declares the member its user addresses — the one its demo page's
// commands send to (docs/patterns/), or the one its prompt says takes the user's message — or everyone for P12.
describe("every committed team's entry (team-default-recipient R8, A2)", () => {
  const REPO = join(import.meta.dirname, '..', '..');
  const ENTRIES: Readonly<Record<string, string>> = {
    // The Chat application's team, and its scripted twin's (T20), which the stage suite copies over modules/chat.
    'modules/chat': 'chat',
    'modules/coding_team': 'director',
    'modules/image_generation': 'director',
    'modules/model_training': 'director',
    'modules/suite_app_chat': 'chat',
    'modules/suite_app_stage': 'stage',
    'modules/suite_coding_team': 'director',
    'modules/suite_image_generation': 'director',
    'modules/suite_jobs': 'runner',
    'modules/suite_model_training': 'director',
    'teams/agent-tool': 'delegator',
    'teams/approval': 'clerk',
    'teams/blackboard': 'editor',
    'teams/budget': 'ping',
    'teams/coding_docs': 'coder',
    'teams/consensus': 'moderator',
    'teams/contract-net': 'manager',
    'teams/critic-loop': 'writer',
    'teams/debate': 'judge',
    'teams/delegation': 'lead',
    'teams/escalation': 'helper',
    'teams/group-chat': 'manager',
    'teams/guardrail': 'writer',
    'teams/hierarchy': 'top',
    'teams/orchestrator': 'lead',
    'teams/pipeline': 'stage-a',
    'teams/plan-execute': 'planner',
    'teams/rainbow': 'supervisor',
    'teams/restart': 'worker',
    'teams/resume': 'supervisor',
    'teams/router': 'router',
    'teams/self-select': 'everyone',
    'teams/spawner': 'lead',
    'teams/suite-duo': 'lead',
    'teams/suite-erase-fails': 'doomed',
    'teams/suite-files': 'a',
    'teams/suite-files-kept': 'keeper',
    'teams/suite-files-sized': 'keeper',
    'teams/suite-files-a12': 'scribe',
    'teams/suite-guided': 'keeper',
    'teams/suite-memory-pair': 'ann',
    'teams/suite-missing-recipe': 'lead',
    'teams/suite-notes': 'a',
    'teams/suite-outside-document': 'stray',
    'teams/suite-remember': 'memo',
    'teams/suite-remember-other': 'other',
    'teams/topics': 'front-page',
    'teams/vote': 'aggregator',
    'teams/watchdog': 'lead',
  };

  it('is exactly this table, for every team.json under teams/ and modules/ the public export ships', () => {
    // The teams it leaves out, video_generation's and the film crew's suite variant's, are
    // tests/unit/teams-tree.test.ts's (docs/plans/archive/oss-release.md R12; the owner's answer to oss-0-2-8-film-crew).
    const found = Object.fromEntries(
      Object.entries(teamEntries(REPO)).filter(([folder]) => shipsPublicly(`${folder}/`)),
    );
    expect(found).toEqual(ENTRIES);
  });
});

// Each rule and failure no other test reached (the round-1 code review of 2026-11-05, R1-COVERAGE-004).
describe('parseTeam, member by member', () => {
  const FOLDER = 'duo';
  const rejected = (members: unknown[]) => {
    try {
      parseTeam({ id: FOLDER, description: 'd', entry: 'lead', members }, 'team.json', FOLDER);
    } catch (error) {
      return { member: (error as TeamDefinitionError).member, rule: (error as TeamDefinitionError).rule };
    }
    throw new Error('it was not refused');
  };

  it.each([
    ['a string', 'lead', 0],
    ['null', null, 0],
    ['a list', [], 0],
  ])('a member that is %s is refused, with its place and no name', (_, member, place) => {
    expect(rejected([member])).toEqual({
      member: null,
      rule: `members[${String(place)}] must be an object {"name", "recipe"}`,
    });
  });

  it('a later member is refused with its own place', () => {
    expect(rejected([{ name: 'lead', recipe: 'lead.json' }, 7])).toEqual({
      member: null,
      rule: 'members[1] must be an object {"name", "recipe"}',
    });
  });

  it('a member with no name is named by its place: its unknown field, and its missing one', () => {
    expect(rejected([{ recipe: 'lead.json', extra: 1 }])).toEqual({
      member: 'members[0]',
      rule: 'unknown field extra',
    });
    expect(rejected([{ recipe: 'lead.json' }])).toEqual({ member: 'members[0]', rule: 'missing field name' });
    expect(rejected([{ name: 7, recipe: 'lead.json' }])).toEqual({
      member: 'members[0]',
      rule: `name must match ${String(NAME_PATTERN)}`,
    });
  });

  it('a named member with no recipe is refused by its name', () => {
    expect(rejected([{ name: 'lead' }])).toEqual({ member: 'lead', rule: 'missing field recipe' });
  });

  it("a team's roots are parsed, and absent ones are none", () => {
    const members = [{ name: 'lead', recipe: 'lead.json' }];
    expect(
      parseTeam(
        { id: FOLDER, description: 'd', entry: 'lead', members, roots: [{ name: 'src', path: '/src', mode: 'read' }] },
        'team.json',
        FOLDER,
      ).roots,
    ).toEqual([{ name: 'src', path: '/src', mode: 'read' }]);
    expect(parseTeam({ id: FOLDER, description: 'd', entry: 'lead', members }, 'team.json', FOLDER).roots).toEqual([]);
  });

  // team-default-recipient R1, A1: a member's name, or everyone, is the entry as written.
  it.each([
    ['lead', 'lead'],
    ['helper', 'helper'],
    ['everyone', 'everyone'],
  ])('an entry of %j is kept as %j', (entry, kept) => {
    const members = [
      { name: 'lead', recipe: 'lead.json' },
      { name: 'helper', recipe: 'helper.json' },
    ];
    expect(parseTeam({ id: FOLDER, description: 'd', entry, members }, 'team.json', FOLDER).entry).toBe(kept);
  });

  it("a team's roots that break their rule are refused, naming the team", () => {
    expect(() =>
      parseTeam(
        { id: FOLDER, description: 'd', entry: 'lead', members: [{ name: 'lead', recipe: 'lead.json' }], roots: 'src' },
        'team.json',
        FOLDER,
      ),
    ).toThrow(new TeamDefinitionError('team.json', null, 'roots must be a list of {"name", "path", "mode"}'));
  });

  // docs/plans/archive/film-crew.md R32: a team may declare what one unit of its work posts, writes and returns.
  const one = [{ name: 'lead', recipe: 'lead.json' }];
  const team = (allowance: unknown) => ({ id: FOLDER, description: 'd', entry: 'lead', members: one, allowance });

  it("a team's allowance is parsed as written, and a team without one has none", () => {
    expect(parseTeam(team(FILM_ALLOWANCE), 'team.json', FOLDER).allowance).toEqual(FILM_ALLOWANCE);
    const without = parseTeam({ id: FOLDER, description: 'd', entry: 'lead', members: one }, 'team.json', FOLDER);
    expect('allowance' in without).toBe(false);
  });

  // docs/plans/archive/film-crew.md R29a: a team may name the member a relaunch resumes, and the message it is sent.
  const resumed = (resume: unknown, extra: Record<string, unknown> = { persist: ['files'] }) => ({
    id: FOLDER,
    description: 'd',
    entry: 'lead',
    members: [...one, { name: 'helper', recipe: 'helper.json' }],
    ...extra,
    resume,
  });

  it("a team's resume is parsed as written, at a text of 1 and of 200 characters, and a team without one has none", () => {
    expect(parseTeam(resumed({ member: 'lead', text: 'continue' }), 'team.json', FOLDER).resume).toEqual({
      member: 'lead',
      text: 'continue',
    });
    for (const text of ['c', 'x'.repeat(200)])
      expect(parseTeam(resumed({ member: 'lead', text }), 'team.json', FOLDER).resume).toEqual({
        member: 'lead',
        text,
      });
    expect('resume' in parseTeam(team(FILM_ALLOWANCE), 'team.json', FOLDER)).toBe(false);
  });

  const RESUME_SHAPE = 'resume must be an object {"member", "text"}, text of 1 to 200 characters';
  it.each([
    [
      'without persist naming files',
      resumed({ member: 'lead', text: 'continue' }, {}),
      'resume needs persist to name "files": the record a relaunch resumes from is kept with the saved files',
    ],
    [
      'with persist naming the board alone',
      resumed({ member: 'lead', text: 'continue' }, { persist: ['board'] }),
      'resume needs persist to name "files": the record a relaunch resumes from is kept with the saved files',
    ],
    [
      'with a member other than the entry',
      resumed({ member: 'helper', text: 'continue' }),
      'resume.member must be the team\'s entry member, "lead", not "helper"',
    ],
    [
      'with a member that is no member',
      resumed({ member: 'nobody', text: 'continue' }),
      'resume.member must be the team\'s entry member, "lead", not "nobody"',
    ],
    ['with a text of 0 characters', resumed({ member: 'lead', text: '' }), RESUME_SHAPE],
    ['with a text of 201 characters', resumed({ member: 'lead', text: 'x'.repeat(201) }), RESUME_SHAPE],
    ['with a text that is not a string', resumed({ member: 'lead', text: 7 }), RESUME_SHAPE],
    ['with no member', resumed({ text: 'continue' }), RESUME_SHAPE],
    ['with a third field', resumed({ member: 'lead', text: 'continue', user: 'alice' }), RESUME_SHAPE],
    ['that is a list', resumed(['lead', 'continue']), RESUME_SHAPE],
  ])('a resume %s is refused at the load, naming the rule', (_what, raw, rule) => {
    expect(() => parseTeam(raw, 'team.json', FOLDER)).toThrow(new TeamDefinitionError('team.json', null, rule));
  });

  it('a team whose entry is everyone can name no member to resume', () => {
    expect(() =>
      parseTeam(
        resumed({ member: 'everyone', text: 'continue' }, { persist: ['files'], entry: 'everyone' }),
        'team.json',
        FOLDER,
      ),
    ).toThrow(
      new TeamDefinitionError(
        'team.json',
        null,
        'resume needs the team\'s entry to be one member, not "everyone": that member is the one resumed',
      ),
    );
  });

  it.each([
    ['a list', [], 'allowance must be an object {base, units}'],
    ['a field it does not have', { ...FILM_ALLOWANCE, seconds: 60 }, 'allowance has an unknown field seconds'],
    [
      'a unit with a negative figure',
      { ...FILM_ALLOWANCE, units: { shot: { posts: 39, bytes: -1, entries: 145, returned: 12 } } },
      'allowance.units.shot.bytes must be a whole number from 0 to 1000000000000, not -1',
    ],
    [
      'fileBytesPerCount with no fileBytes',
      {
        ...FILM_ALLOWANCE,
        units: { partReel: { posts: 0, bytes: 0, entries: 0, returned: 0, fileBytesPerCount: true } },
      },
      'allowance.units.partReel.fileBytesPerCount needs allowance.units.partReel.fileBytes',
    ],
  ])('an allowance that is %s is refused at the load, naming the figure', (_what, allowance, rule) => {
    expect(() => parseTeam(team(allowance), 'team.json', FOLDER)).toThrow(
      new TeamDefinitionError('team.json', null, rule),
    );
  });
});

describe("loadTeam, a member's recipe the daemon cannot read", () => {
  it('a recipe that is a link to itself rejects with the read error, never a rule', async () => {
    await rm(join(dir, 'lead.json'));
    await symlink(join(dir, 'lead.json'), join(dir, 'lead.json'));
    await write(valid());
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(TeamDefinitionError);
    expect((error as NodeJS.ErrnoException).code).toBe('ELOOP');
  });

  it('a recipe it may not open fails naming the member and EACCES, with the read error as its cause', async () => {
    await chmod(join(dir, 'lead.json'), 0o000);
    await write(valid());
    const error = await loadTeam(teams, 'duo').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as TeamDefinitionError).member).toBe('lead');
    expect((error as TeamDefinitionError).rule).toBe('recipe "lead.json" cannot be read (EACCES)');
    expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe('EACCES');
  });

  it('any other read error rejects with that error, never a rule', async () => {
    const eio = Object.assign(new Error('EIO'), { code: 'EIO' });
    await write(valid());
    readFault.path = await realpath(join(dir, 'lead.json'));
    readFault.error = eio;
    try {
      await expect(loadTeam(teams, 'duo')).rejects.toBe(eio);
    } finally {
      readFault.path = undefined;
    }
  });
});

describe("loadTeam, a launch grant's recipe (patterns-phase-3 R29)", () => {
  const granting = async (helper: (path: string) => Promise<void>) => {
    await writeFile(
      join(dir, 'lead.json'),
      JSON.stringify({ ...recipe('lead'), launch: { recipes: ['helper'], maxPerConversation: 1 } }),
    );
    await write({ ...valid(), entry: 'lead', members: [{ name: 'lead', recipe: 'lead.json' }] });
    await helper(join(dir, 'helper.json'));
    return loadTeam(teams, 'duo').catch((e: unknown) => e);
  };

  it('a file that is not JSON fails naming the member and the id, with the parse error as its cause', async () => {
    const error = await granting((path) => writeFile(path, '{nope'));
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as TeamDefinitionError).member).toBe('lead');
    expect((error as TeamDefinitionError).rule).toMatch(/^launch names "helper": helper\.json is not valid JSON: /);
    expect((error as Error).cause).toBeInstanceOf(SyntaxError);
  });

  it('a file that breaks the recipe schema fails naming the member, the id and the rule, with its cause', async () => {
    const error = await granting((path) => writeFile(path, JSON.stringify({ ...recipe('helper'), extra: 1 })));
    expect(error).toBeInstanceOf(TeamDefinitionError);
    expect((error as TeamDefinitionError).member).toBe('lead');
    expect((error as TeamDefinitionError).rule).toBe(
      `launch names "helper": ${((error as Error).cause as DefinitionError).problem}`,
    );
    expect((error as Error).cause).toBeInstanceOf(DefinitionError);
  });

  it('a directory rejects with the read error, never a rule', async () => {
    const error = await granting((path) => mkdir(path));
    expect(error).not.toBeInstanceOf(TeamDefinitionError);
    expect((error as NodeJS.ErrnoException).code).toBe('EISDIR');
  });

  it('a link to itself rejects with the read error, never a rule', async () => {
    const error = await granting((path) => symlink(path, path));
    expect(error).not.toBeInstanceOf(TeamDefinitionError);
    expect((error as NodeJS.ErrnoException).code).toBe('ELOOP');
  });
});

describe('a launched recipe and a model ladder (docs/plans/archive/model-ladder.md R11, A11)', () => {
  const base = {
    image: 'default-image',
    description: 'x',
    prompt: 'p',
    startupTimeoutMs: 1000,
    messageTimeoutMs: 2000,
    chat: { temperature: 0 },
    tools: [],
  };
  /** teams/crew/ in a new root: lead.json naming `lead`'s model or ladder and granting helper.json, naming `helper`'s. */
  async function crew(lead: Record<string, string>, helper: Record<string, string>): Promise<string> {
    const at = await mkdtemp(join(tmpdir(), 'asha-ladder-'));
    const folder = join(at, 'teams', 'crew');
    await mkdir(folder, { recursive: true });
    const json = (name: string, value: unknown) => writeFile(join(folder, name), JSON.stringify(value));
    await json('lead.json', { ...base, id: 'lead', ...lead, launch: { recipes: ['helper'], maxPerConversation: 1 } });
    await json('helper.json', { ...base, id: 'helper', ...helper });
    await json('team.json', {
      id: 'crew',
      description: 'A crew.',
      entry: 'lead',
      members: [{ name: 'lead', recipe: 'lead.json' }],
    });
    return join(at, 'teams');
  }

  it("loads a launched recipe naming its granter's ladder", async () => {
    const team = await loadTeam(await crew({ modelLadder: 'coding' }, { modelLadder: 'coding' }), 'crew');
    expect(team.members[0]?.launchable.map((l) => [l.recipe.id, l.recipe.modelLadder])).toEqual([['helper', 'coding']]);
  });

  it.each([
    ['a model', { model: 'small-model' }, '"small-model"'],
    ['another ladder', { modelLadder: 'review' }, 'ladder "review"'],
  ])('refuses a launched recipe naming %s, saying ladder "coding"', async (_, helper, named) => {
    await expect(loadTeam(await crew({ modelLadder: 'coding' }, helper), 'crew')).rejects.toThrow(
      `a launched recipe runs on the granting recipe's image "default-image" and ladder "coding", not "default-image" and ${named}`,
    );
  });

  it('refuses a launched recipe naming a ladder when its granter names a model', async () => {
    await expect(loadTeam(await crew({ model: 'small-model' }, { modelLadder: 'coding' }), 'crew')).rejects.toThrow(
      `a launched recipe runs on the granting recipe's image "default-image" and model "small-model", not "default-image" and ladder "coding"`,
    );
  });
});

// docs/plans/archive/coding-team.md R8 (A8's load half): a team may declare `workspace: {"path": "/repo"}`, and then every
// member its mode, "read-write" or "read-only"; a team without the key keeps today's single mount, and no member of it
// may name a mode. The workspace is a docker volume inside asha's VM: any other path, a host path among them, is
// refused at load.
describe('a team workspace (coding-team R8, A8)', () => {
  const FOLDER = 'duo';
  const coding = (overrides: Record<string, unknown> = {}) => ({
    id: FOLDER,
    description: 'd',
    entry: 'lead',
    workspace: { path: '/repo' },
    members: [
      { name: 'lead', recipe: 'lead.json', workspace: 'read-write' },
      { name: 'helper', recipe: 'helpers/helper.json', workspace: 'read-only' },
    ],
    ...overrides,
  });
  const refusal = (raw: unknown) => {
    try {
      parseTeam(raw, 'team.json', FOLDER);
    } catch (error) {
      expect((error as Error).constructor).toBe(TeamDefinitionError);
      return { member: (error as TeamDefinitionError).member, rule: (error as TeamDefinitionError).rule };
    }
    throw new Error('it was not refused');
  };

  it('parses the workspace and each member of both modes', () => {
    const team = parseTeam(coding(), 'team.json', FOLDER);
    expect(team.workspace).toStrictEqual({ path: '/repo' });
    expect(team.members).toStrictEqual([
      { name: 'lead', recipe: 'lead.json', topics: [], workspace: 'read-write' },
      { name: 'helper', recipe: 'helpers/helper.json', topics: [], workspace: 'read-only' },
    ]);
  });

  it('loads the workspace and the members’ modes onto the team', async () => {
    await write(coding());
    const team = await loadTeam(teams, 'duo');
    expect(team.workspace).toStrictEqual({ path: '/repo' });
    expect(team.members.map((m) => [m.name, m.workspace])).toStrictEqual([
      ['lead', 'read-write'],
      ['helper', 'read-only'],
    ]);
  });

  it('a team without the key has no workspace, and its members no mode', async () => {
    await write(valid());
    const team = await loadTeam(teams, 'duo');
    expect('workspace' in team).toBe(false);
    expect(team.members.map((m) => 'workspace' in m)).toStrictEqual([false, false]);
  });

  it.each([
    ['a host path', { path: '/Users/someone/project' }],
    ['another container path', { path: '/work' }],
    ['a relative path', { path: 'repo' }],
    ['no path', {}],
    ['an unknown key', { path: '/repo', size: 1 }],
    ['a string', '/repo'],
    ['null', null],
  ])('refuses a workspace that is %s, naming R8', (_, workspace) => {
    expect(refusal(coding({ workspace }))).toStrictEqual({
      member: null,
      rule: 'workspace must be {"path": "/repo"}: the workspace is a docker volume inside asha\'s VM, never a host path (docs/plans/archive/coding-team.md R8)',
    });
  });

  it('refuses a member with no mode in a team that declares a workspace, naming the member', () => {
    expect(
      refusal(
        coding({
          members: [
            { name: 'lead', recipe: 'lead.json', workspace: 'read-write' },
            { name: 'helper', recipe: 'helpers/helper.json' },
          ],
        }),
      ),
    ).toStrictEqual({
      member: 'helper',
      rule: 'missing field workspace: the team declares a workspace, so each member says "read-write" or "read-only" (docs/plans/archive/coding-team.md R8)',
    });
  });

  it.each([
    ['another word', 'write'],
    ['a boolean', true],
  ])('refuses a member mode that is %s', (_, mode) => {
    expect(refusal(coding({ members: [{ name: 'lead', recipe: 'lead.json', workspace: mode }] }))).toStrictEqual({
      member: 'lead',
      rule: 'workspace must be "read-write" or "read-only" (docs/plans/archive/coding-team.md R8)',
    });
  });

  it('refuses a member mode in a team that declares no workspace', () => {
    expect(refusal(coding({ workspace: undefined }))).toStrictEqual({
      member: 'lead',
      rule: 'workspace is given, but the team declares none (docs/plans/archive/coding-team.md R8)',
    });
  });
});

describe('team notes (docs/plans/archive/team-notes.md R2, R3; A3)', () => {
  const F = 'teams/duo/team.json';
  const base = (): Record<string, unknown> => ({
    id: 'duo',
    description: 'Two agents.',
    entry: 'lead',
    members: [
      { name: 'lead', recipe: 'lead.json' },
      { name: 'help', recipe: 'help.json' },
    ],
  });
  const kinds = [
    { kind: 'fact', scope: 'server', writers: ['lead'] },
    { kind: 'pref', scope: 'user', writers: ['lead', 'help'] },
  ];
  const refusal = (notes: unknown, scopes?: readonly ('server' | 'user')[]): unknown => {
    try {
      parseTeam({ ...base(), notes }, F, 'duo', scopes);
    } catch (error) {
      return error;
    }
    return 'accepted';
  };

  it('a valid declaration parses to the same object; a team without notes parses with no notes key', () => {
    expect(parseTeam({ ...base(), notes: { kinds } }, F, 'duo').notes).toEqual({ kinds });
    expect('notes' in parseTeam(base(), F, 'duo')).toBe(false);
  });

  it('each refusal of R3 yields its exact text', () => {
    const list = 'notes.kinds must be a list of 1 to 16 kinds';
    const shape = 'notes.kinds[0] must be an object {"kind", "scope", "writers"}';
    const name = (json: string) =>
      `notes.kinds[1].kind ${json} must be 1 to 32 lowercase letters, digits and hyphens, starting with a letter, and unique`;
    const writers = (json: string) =>
      `notes.kinds[0].writers must name 1 to 20 of the team's members: ${json} is not one`;
    const one = (over: Record<string, unknown>) => ({ kinds: [{ ...kinds[0], ...over }] });
    const cases: [unknown, string][] = [
      [[], list],
      [{}, list],
      [{ kinds: [] }, list],
      [{ kinds, extra: 1 }, list],
      [
        { kinds: Array.from({ length: 17 }, (_, i) => ({ kind: `k${String(i)}`, scope: 'user', writers: ['lead'] })) },
        list,
      ],
      [{ kinds: ['fact'] }, shape],
      [{ kinds: [{ kind: 'fact', scope: 'server' }] }, shape],
      [{ kinds: [{ ...kinds[0], extra: 1 }] }, shape],
      [{ kinds: [kinds[0], { ...kinds[1], kind: 'fact' }] }, name('"fact"')],
      [{ kinds: [kinds[0], { ...kinds[1], kind: 'Pref' }] }, name('"Pref"')],
      [{ kinds: [kinds[0], { ...kinds[1], kind: 'a'.repeat(33) }] }, name(`"${'a'.repeat(33)}"`)],
      [{ kinds: [kinds[0], { ...kinds[1], kind: 7 }] }, name('7')],
      [one({ scope: 'team' }), 'notes.kinds[0].scope "team" must be one of server, user'],
      [one({ writers: [] }), writers('[]')],
      [one({ writers: 'lead' }), writers('"lead"')],
      [one({ writers: ['lead', 'lead'] }), writers('"lead"')],
      [one({ writers: ['everyone'] }), writers('"everyone"')],
      [one({ writers: ['nobody'] }), writers('"nobody"')],
      [
        one({ writers: Array.from({ length: 21 }, () => 'lead') }),
        writers(JSON.stringify(Array.from({ length: 21 }, () => 'lead'))),
      ],
    ];
    for (const [notes, rule] of cases)
      expect([notes, refusal(notes)]).toEqual([notes, new TeamDefinitionError(F, null, rule)]);
  });

  it("with scopes ['user'] passed to parseTeam, a server kind is refused with the per-user text, a user kind accepted", () => {
    expect(refusal({ kinds }, ['user'])).toEqual(
      new TeamDefinitionError(
        F,
        null,
        `notes.kinds[0].scope "server" must be one of user: the owner's answer to team-notes-scope keeps every note per user`,
      ),
    );
    expect(parseTeam({ ...base(), notes: { kinds: [kinds[1]] } }, F, 'duo', ['user']).notes).toEqual({
      kinds: [kinds[1]],
    });
  });

  it('loadTeam carries the declaration onto the team', async () => {
    await write({ ...valid(), notes: { kinds: [{ kind: 'fact', scope: 'server', writers: ['lead'] }] } });
    expect((await loadTeam(teams, 'duo')).notes).toEqual({
      kinds: [{ kind: 'fact', scope: 'server', writers: ['lead'] }],
    });
    await write(valid());
    expect('notes' in (await loadTeam(teams, 'duo'))).toBe(false);
  });
});

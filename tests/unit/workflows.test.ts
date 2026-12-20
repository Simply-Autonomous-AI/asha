// Workflows, phase 1 (docs/plans/archive/workflows.md R1, R2, R5; A1, A2's listing, A5): workflow.json parsed as data, each
// fault its exact problem; the daemon's listing of a root's workflows/ in code-unit order, its team and member checked
// against the daemon's definitions; a workflow being installed listed whole; a run's own channel; and the shipped
// workflows shipped by the public export. The cases over this tree's host packs (their install state, read from their
// manifests, and the shipped workflows listed from the packs' teams) are in the internal workflows-tree.test.ts
// (docs/plans/archive/oss-release.md R12).

import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listWorkflows } from '../../src/daemon/workflows/index.js';
import { MODULE_ID_PATTERN } from '../../src/shared/modules.js';
import { NAME_PATTERN } from '../../src/shared/protocol.js';
import { PACK_ID, parseWorkflow, workflowChannel, workflowStaysLine } from '../../src/shared/workflow.js';
import { classify, readManifest } from '../../tools/oss/manifest.mjs';

const REPO = join(import.meta.dirname, '..', '..');
const GOOD = { title: 'A mug', team: 'image_generation', to: 'director-1', prompt: 'a blue mug' };
const text = (body: unknown): string => JSON.stringify(body);
const TEAM_FAULT =
  "team: must be a team's id, a folder's (/^[a-z][a-z0-9-]{0,31}$/) or a pack's (/^[a-z][a-z0-9_]{0,31}$/)";

describe('workflow.json (R1; A1)', () => {
  it('a good definition parses, its end defaulted to "stop"', () => {
    expect(parseWorkflow(text(GOOD))).toEqual({ ok: true, definition: { ...GOOD, end: 'stop' } });
    expect(parseWorkflow(text({ ...GOOD, end: 'stay' }))).toEqual({ ok: true, definition: { ...GOOD, end: 'stay' } });
    // The gate's own workflow (R2): markable, so a plain listing leaves it out.
    expect(parseWorkflow(text({ ...GOOD, gate: true }))).toEqual({
      ok: true,
      definition: { ...GOOD, end: 'stop', gate: true },
    });
    // A folder team's hyphens, a line feed and a tab in the prompt, the characters just outside the control ranges
    // (space U+0020, ~ U+007E, no-break space U+00A0), and the bounds' own lengths all parse.
    const edge = {
      ...GOOD,
      team: 'critic-loop',
      title: 't'.repeat(80),
      prompt: `${'p'.repeat(3995)}\n\t \u007e\u00a0`,
    };
    expect(parseWorkflow(text(edge))).toEqual({ ok: true, definition: { ...edge, end: 'stop' } });
  });

  it.each([
    ['an unknown key', { ...GOOD, schedule: 'daily' }, 'unknown key(s): schedule'],
    ['no title', { team: GOOD.team, to: GOOD.to, prompt: GOOD.prompt }, 'missing key(s): title'],
    ['no team', { title: GOOD.title, to: GOOD.to, prompt: GOOD.prompt }, 'missing key(s): team'],
    ['no to', { title: GOOD.title, team: GOOD.team, prompt: GOOD.prompt }, 'missing key(s): to'],
    ['no prompt', { title: GOOD.title, team: GOOD.team, to: GOOD.to }, 'missing key(s): prompt'],
    ['an empty title', { ...GOOD, title: '' }, 'title: must not be empty'],
    ['an 81-character title', { ...GOOD, title: 't'.repeat(81) }, 'title: is 81 characters, over 80'],
    ['a numeric title', { ...GOOD, title: 7 }, 'title: must be a string'],
    ['a capital in the team', { ...GOOD, team: 'Text' }, TEAM_FAULT],
    ['a team of 33 characters', { ...GOOD, team: `t${'x'.repeat(32)}` }, TEAM_FAULT],
    ['a team mixing _ and -', { ...GOOD, team: 'a_-b' }, TEAM_FAULT],
    ['an underscore in to', { ...GOOD, to: 'director_1' }, 'to: must match /^[a-z][a-z0-9-]{0,31}$/'],
    ['an empty prompt', { ...GOOD, prompt: '' }, 'prompt: must not be empty'],
    ['a 4,001-character prompt', { ...GOOD, prompt: 'p'.repeat(4001) }, 'prompt: is 4001 characters, over 4000'],
    [
      'a bell in the prompt',
      { ...GOOD, prompt: 'a\u0007b' },
      'prompt: holds a control character other than line feed and tab',
    ],
    [
      'a C1 control in the prompt',
      { ...GOOD, prompt: 'a\u0085b' },
      'prompt: holds a control character other than line feed and tab',
    ],
    // R1: no C0 or C1 control or DEL but line feed and tab: each range's bounds, carriage return and DEL.
    ...[0x00, 0x08, 0x0b, 0x0d, 0x1f, 0x7f, 0x80, 0x9f].map((code): [string, unknown, string] => [
      `U+${code.toString(16).padStart(4, '0').toUpperCase()} in the prompt`,
      { ...GOOD, prompt: `a${String.fromCharCode(code)}b` },
      'prompt: holds a control character other than line feed and tab',
    ]),
    ['an end of "idle"', { ...GOOD, end: 'idle' }, 'end: must be "stop" or "stay"'],
    ['a gate of false', { ...GOOD, gate: false }, 'gate: must be true when present'],
    ['a gate of "yes"', { ...GOOD, gate: 'yes' }, 'gate: must be true when present'],
    ['an array', [GOOD], 'workflow.json must hold an object'],
    ['null', null, 'workflow.json must hold an object'],
    // R1: the first fault, in the order unknown keys, missing keys, title, team, to, prompt, end — each case two
    // adjacent faults, the earlier named.
    [
      'an unknown key and a missing key',
      { title: GOOD.title, team: GOOD.team, to: GOOD.to, schedule: 'daily' },
      'unknown key(s): schedule',
    ],
    ['two missing keys', { to: GOOD.to, prompt: GOOD.prompt }, 'missing key(s): title, team'],
    ['a missing key and an empty title', { title: '', team: GOOD.team, to: GOOD.to }, 'missing key(s): prompt'],
    ['an empty title and a bad team', { ...GOOD, title: '', team: 'Text' }, 'title: must not be empty'],
    ['a bad team and a bad to', { ...GOOD, team: 'Text', to: 'director_1' }, TEAM_FAULT],
    [
      'a bad to and an empty prompt',
      { ...GOOD, to: 'director_1', prompt: '' },
      'to: must match /^[a-z][a-z0-9-]{0,31}$/',
    ],
    [
      'an over-long prompt holding a control',
      { ...GOOD, prompt: `\u0007${'p'.repeat(4000)}` },
      'prompt: is 4001 characters, over 4000',
    ],
    [
      'a control in the prompt and an end of "idle"',
      { ...GOOD, prompt: 'a\u0007b', end: 'idle' },
      'prompt: holds a control character other than line feed and tab',
    ],
  ])('%s is refused with its exact problem', (_, body, problem) => {
    expect(parseWorkflow(text(body))).toEqual({ ok: false, problem });
  });

  it('text that is not JSON is refused naming the parser’s message', () => {
    expect(parseWorkflow('{"title":')).toEqual({
      ok: false,
      problem: `workflow.json is not JSON: ${jsonError('{"title":')}`,
    });
  });
});

describe('the listing (R1, R2; A2)', () => {
  let root = '';
  afterEach(async () => {
    if (root !== '') await rm(root, { recursive: true, force: true });
  });

  /** The definitions the listing reads: image_generation's four members, and a team that does not load. */
  const teamMembers = vi.fn((team: string): Promise<readonly string[] | string> =>
    Promise.resolve(
      team === 'image_generation'
        ? ['director', 'analyst', 'writer', 'critic']
        : 'no team named "' + team + '" (no teams/' + team + '/team.json)',
    ),
  );
  beforeEach(() => {
    teamMembers.mockClear();
  });

  async function rootWith(folders: Readonly<Record<string, string | undefined>>): Promise<string> {
    root = await mkdtemp(join(tmpdir(), 'asha-workflows-'));
    await mkdir(join(root, 'workflows'));
    for (const [name, body] of Object.entries(folders)) {
      await mkdir(join(root, 'workflows', name));
      if (body !== undefined) await writeFile(join(root, 'workflows', name, 'workflow.json'), body);
    }
    return root;
  }

  it('a root without workflows/ ships none', async () => {
    root = await mkdtemp(join(tmpdir(), 'asha-workflows-'));
    expect(await listWorkflows({ root, teamMembers })).toEqual({ shipped: false, workflows: [] });
    expect(teamMembers.mock.calls).toEqual([]);
  });

  it('lists every entry in code-unit order, each fault its problem, dot entries left out', async () => {
    await rootWith({
      zeta: text(GOOD),
      alpha: text({ ...GOOD, end: 'stay' }),
      'no-file': undefined,
      broken: '{',
      Upper: text(GOOD),
      [`a${'b'.repeat(23)}`]: text(GOOD),
      'no-team': text({ ...GOOD, team: 'gone' }),
      'no-member': text({ ...GOOD, to: 'painter-1' }),
      'second-handle': text({ ...GOOD, to: 'director-2' }),
    });
    await writeFile(join(root, 'workflows', '.DS_Store'), '');
    // A file, not a folder, under a name a workflow may have: it holds no workflow.json (ENOTDIR); one under any other
    // name is refused for its name first.
    await writeFile(join(root, 'workflows', 'stray'), text(GOOD));
    await writeFile(join(root, 'workflows', 'stray.json'), text(GOOD));
    expect(await listWorkflows({ root, teamMembers })).toEqual({
      shipped: true,
      workflows: [
        { name: 'Upper', problem: "the folder's name must match /^[a-z][a-z0-9-]{0,22}$/" },
        { name: `a${'b'.repeat(23)}`, problem: "the folder's name must match /^[a-z][a-z0-9-]{0,22}$/" },
        { name: 'alpha', ...GOOD, end: 'stay' },
        { name: 'broken', problem: `workflow.json is not JSON: ${jsonError('{')}` },
        { name: 'no-file', problem: 'it holds no workflow.json' },
        {
          name: 'no-member',
          problem:
            "to: painter-1 is none of team image_generation's members (director-1, analyst-1, writer-1, critic-1)",
        },
        { name: 'no-team', problem: 'team gone: no team named "gone" (no teams/gone/team.json)' },
        {
          name: 'second-handle',
          problem:
            "to: director-2 is none of team image_generation's members (director-1, analyst-1, writer-1, critic-1)",
        },
        { name: 'stray', problem: 'it holds no workflow.json' },
        { name: 'stray.json', problem: "the folder's name must match /^[a-z][a-z0-9-]{0,22}$/" },
        { name: 'zeta', ...GOOD, end: 'stop' },
      ],
    });
    // The definitions are asked once per folder whose workflow.json parsed, in the listing's order (alpha, no-member,
    // no-team, second-handle, zeta); never for a folder refused for its name, its file or its JSON.
    expect(teamMembers.mock.calls).toEqual([
      ['image_generation'],
      ['image_generation'],
      ['gone'],
      ['image_generation'],
      ['image_generation'],
    ]);
  });

  it('a workflow marked gate is left out unless the listing asks for all (R2)', async () => {
    await rootWith({ open: text(GOOD), hidden: text({ ...GOOD, gate: true }) });
    expect(await listWorkflows({ root, teamMembers })).toEqual({
      shipped: true,
      workflows: [{ name: 'open', ...GOOD, end: 'stop' }],
    });
    // It is not even checked against the definitions while left out; asked for, it is listed whole.
    expect(teamMembers.mock.calls).toEqual([['image_generation']]);
    expect(await listWorkflows({ root, teamMembers }, true)).toEqual({
      shipped: true,
      workflows: [
        { name: 'hidden', ...GOOD, end: 'stop', gate: true },
        { name: 'open', ...GOOD, end: 'stop' },
      ],
    });
    expect(teamMembers.mock.calls).toEqual([['image_generation'], ['image_generation'], ['image_generation']]);
  });

  it('a 23-character name is a workflow, and a run’s channel on it is exactly 32 characters', async () => {
    const name = `a${'b'.repeat(22)}`;
    await rootWith({ [name]: text(GOOD) });
    const listed = await listWorkflows({ root, teamMembers });
    expect([listed.workflows, teamMembers.mock.calls]).toEqual([
      [{ name, ...GOOD, end: 'stop' }],
      [['image_generation']],
    ]);
    expect(workflowChannel(name, new Uint8Array([0, 0x0f, 0xa0, 0xff]))).toBe(`${name}-000fa0ff`);
    expect(workflowChannel(name, new Uint8Array(4))).toHaveLength(32);
  });

  // R1-COVERAGE-002 (the code review of text-to-image step 4): a read the listing cannot make is the daemon's
  // failure, thrown, never a folder's problem or an empty listing.
  it('a workflow.json it may not read, and a workflows/ it may not list, throw their EACCES', async () => {
    await rootWith({ locked: text(GOOD) });
    await chmod(join(root, 'workflows', 'locked', 'workflow.json'), 0o000);
    await expect(listWorkflows({ root, teamMembers })).rejects.toMatchObject({
      code: 'EACCES',
      syscall: 'open',
      path: join(root, 'workflows', 'locked', 'workflow.json'),
    });
    await chmod(join(root, 'workflows'), 0o000);
    try {
      await expect(listWorkflows({ root, teamMembers })).rejects.toMatchObject({
        code: 'EACCES',
        syscall: 'scandir',
        path: join(root, 'workflows'),
      });
    } finally {
      await chmod(join(root, 'workflows'), 0o700);
    }
    // Neither read reached the definitions.
    expect(teamMembers.mock.calls).toEqual([]);
  });
});

describe('a host pack lists its install state until it is installed (R2; R1-DESIGN-005; host-pack-auto-install R5, R6)', () => {
  it('through the listing, a workflow being installed is listed whole with its note, its `to` checked against the definition’s members (R6)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-workflows-'));
    try {
      for (const [name, body] of [
        ['mug', GOOD],
        ['no-member', { ...GOOD, to: 'painter-1' }],
      ] as const) {
        await mkdir(join(root, 'workflows', name), { recursive: true });
        await writeFile(join(root, 'workflows', name, 'workflow.json'), text(body));
      }
      const installing = (): Promise<{ members: readonly string[]; installing: string }> =>
        Promise.resolve({
          members: ['director', 'analyst', 'writer', 'critic'],
          installing: 'its pack image_generation is being installed: …',
        });
      expect(await listWorkflows({ root, teamMembers: installing })).toEqual({
        shipped: true,
        workflows: [
          {
            name: 'mug',
            ...GOOD,
            end: 'stop',
            installing: 'team image_generation: its pack image_generation is being installed: …',
          },
          {
            name: 'no-member',
            problem:
              "to: painter-1 is none of team image_generation's members (director-1, analyst-1, writer-1, critic-1)",
          },
        ],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('the id patterns the portal cannot import (R1)', () => {
  it("PACK_ID is modules.ts's MODULE_ID_PATTERN, and a team's id is either it or NAME_PATTERN", () => {
    const team = (id: string) => parseWorkflow(JSON.stringify({ title: 't', team: id, to: 'a-1', prompt: 'p' }));
    const ids = ['image_generation', 'delegation', 'a', 'a'.repeat(32), 'a'.repeat(33), 'A', '1a', 'a-b_c', 'a.b'];
    expect([
      String(PACK_ID),
      ids.map((id) => team(id).ok),
      ids.map((id) => PACK_ID.test(id) || NAME_PATTERN.test(id)),
    ]).toEqual([
      String(MODULE_ID_PATTERN),
      [true, true, true, true, false, false, false, false, false],
      [true, true, true, true, false, false, false, false, false],
    ]);
  });
});

describe('a run’s channel and its stay line (R3)', () => {
  it('names four random bytes in hex, and refuses another count', () => {
    expect(workflowChannel('t', new Uint8Array([1, 2, 3, 254]))).toBe('t-010203fe');
    expect(() => workflowChannel('t', new Uint8Array(3))).toThrow(
      new RangeError('a workflow channel takes 4 random bytes, not 3'),
    );
  });

  it('says why the team stays, when it asked', () => {
    expect([workflowStaysLine('t-1', false), workflowStaysLine('t-1', true)]).toEqual([
      'its agents stay online on channel t-1; asha --stop channel=t-1 ends them\n',
      'its agents stay online on channel t-1 to hear your answer; asha --stop channel=t-1 ends them\n',
    ]);
  });
});

function jsonError(raw: string): string {
  try {
    JSON.parse(raw);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`${raw} parsed`);
}

describe('the shipped workflows (R5; A5)', () => {
  it('the public export ships every tracked file under workflows/ but the film crew’s two (tools/oss/manifest.json)', () => {
    const manifest = readManifest(REPO);
    const tracked = execFileSync('git', ['ls-files', '-z', 'workflows/'], { cwd: REPO, encoding: 'utf8' })
      .split('\0')
      .filter((f) => f !== '');
    // Each file's class by the manifest's longest matching entry: an exclude under workflows/ would keep it out. The
    // film crew's two, film-crew and film-crew-fx, stay out with the crew (the owner's answer to oss-0-2-8-film-crew;
    // docs/plans/archive/oss-release.md R2), so a published clone holds only the four below.
    const crew = (f: string): boolean =>
      f.startsWith('workflows/film-crew/') || f.startsWith('workflows/film-crew-fx/');
    expect([
      [
        'workflows/image-generation/workflow.json',
        'workflows/image-generation-fx/workflow.json',
        'workflows/video-generation/workflow.json',
        'workflows/video-generation-fx/workflow.json',
      ].every((f) => tracked.includes(f)),
      tracked.map((f) => [f, classify(manifest, f)]),
      ['workflows/film-crew/workflow.json', 'workflows/film-crew-fx/workflow.json'].map((f) => classify(manifest, f)),
    ]).toEqual([true, tracked.map((f) => [f, crew(f) ? 'exclude' : 'ship']), ['exclude', 'exclude']]);
  });
});
